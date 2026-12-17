// Clarinha.exe: launcher Windows (também compila para Linux/macOS).
// Inicia, abre o painel com ingresso descartável, para, faz backup e restauração testável.
// Usa apenas Docker Desktop + Docker Compose. Não guarda nem exibe segredos.
package main

import (
	"bufio"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"
)

const projeto = "clarinha"

var base string
var entrada = bufio.NewReader(os.Stdin)

func main() {
	exe, err := os.Executable()
	if err != nil {
		falhar(err)
	}
	base = filepath.Dir(exe)
	if _, err := os.Stat(filepath.Join(base, "docker-compose.yml")); err != nil {
		// Permite rodar com `go run` a partir de launcher/.
		if wd, _ := os.Getwd(); fileExists(filepath.Join(wd, "docker-compose.yml")) {
			base = wd
		} else if fileExists(filepath.Join(wd, "..", "docker-compose.yml")) {
			base = filepath.Join(wd, "..")
		} else {
			falhar(errors.New("coloque o Clarinha.exe na pasta da Clarinha (onde está o docker-compose.yml)"))
		}
	}
	args := os.Args[1:]
	if len(args) == 0 {
		menu()
		return
	}
	executar(args[0], args[1:])
}

func menu() {
	for {
		fmt.Println()
		fmt.Println("==== Clarinha — Alan Perin Advogados ====")
		fmt.Println(" 1) Iniciar (Dry Run sempre ligado ao iniciar)")
		fmt.Println(" 2) Abrir painel")
		fmt.Println(" 3) Parar")
		fmt.Println(" 4) Status")
		fmt.Println(" 5) Fazer backup (e verificar)")
		fmt.Println(" 6) Verificar um backup")
		fmt.Println(" 7) Restaurar backup")
		fmt.Println(" 8) Carregar dados FICTÍCIOS para demonstração")
		fmt.Println(" 0) Sair")
		op := perguntar("Escolha: ")
		cmds := map[string]string{"1": "iniciar", "2": "painel", "3": "parar", "4": "status", "5": "backup", "6": "verificar-backup", "7": "restaurar", "8": "demo"}
		if op == "0" || op == "" {
			return
		}
		if c, ok := cmds[op]; ok {
			executar(c, nil)
		}
	}
}

func executar(cmd string, args []string) {
	var err error
	switch cmd {
	case "iniciar":
		err = iniciar()
	case "painel":
		err = abrirPainel()
	case "parar":
		err = compose("stop")
	case "status":
		err = status()
	case "backup":
		var arq string
		arq, err = backup()
		if err == nil {
			err = verificarBackup(arq)
		}
	case "verificar-backup":
		err = verificarBackup(escolherBackup(args))
	case "restaurar":
		err = restaurar(escolherBackup(args))
	case "demo":
		err = demo()
	case "apagar-base":
		err = apagarBase()
	default:
		fmt.Println("Comandos: iniciar | painel | parar | status | backup | verificar-backup [arquivo] | restaurar [arquivo] | demo | apagar-base")
		return
	}
	if err != nil {
		fmt.Println("ERRO:", err)
		if len(os.Args) > 1 {
			os.Exit(1)
		}
	}
}

// ---------------------------------------------------------------- .env

func lerEnv() map[string]string {
	m := map[string]string{}
	b, err := os.ReadFile(filepath.Join(base, ".env"))
	if err != nil {
		return m
	}
	for _, l := range strings.Split(strings.ReplaceAll(string(b), "\r\n", "\n"), "\n") {
		l = strings.TrimSpace(l)
		if l == "" || strings.HasPrefix(l, "#") {
			continue
		}
		if k, v, ok := strings.Cut(l, "="); ok {
			m[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	return m
}

// Atualiza chaves no .env preservando comentários e a ordem.
func gravarEnv(novos map[string]string) error {
	caminho := filepath.Join(base, ".env")
	b, err := os.ReadFile(caminho)
	if err != nil {
		return err
	}
	linhas := strings.Split(strings.ReplaceAll(string(b), "\r\n", "\n"), "\n")
	feitos := map[string]bool{}
	for i, l := range linhas {
		if k, _, ok := strings.Cut(l, "="); ok && !strings.HasPrefix(strings.TrimSpace(l), "#") {
			if v, tem := novos[strings.TrimSpace(k)]; tem {
				linhas[i] = strings.TrimSpace(k) + "=" + v
				feitos[strings.TrimSpace(k)] = true
			}
		}
	}
	chaves := make([]string, 0)
	for k := range novos {
		if !feitos[k] {
			chaves = append(chaves, k)
		}
	}
	sort.Strings(chaves)
	for _, k := range chaves {
		linhas = append(linhas, k+"="+novos[k])
	}
	return os.WriteFile(caminho, []byte(strings.Join(linhas, "\n")), 0o600)
}

func segredo(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		falhar(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func prepararEnv() error {
	caminho := filepath.Join(base, ".env")
	if !fileExists(caminho) {
		ex, err := os.ReadFile(filepath.Join(base, ".env.example"))
		if err != nil {
			return errors.New(".env.example não encontrado")
		}
		if err := os.WriteFile(caminho, ex, 0o600); err != nil {
			return err
		}
		fmt.Println("Arquivo .env criado nesta pasta (local, fora do Git e da imagem).")
	}
	env := lerEnv()
	novos := map[string]string{}
	if env["POSTGRES_PASSWORD"] == "" {
		novos["POSTGRES_PASSWORD"] = segredo(24)
	}
	if env["CLARINHA_PIMENTA_CPF"] == "" {
		novos["CLARINHA_PIMENTA_CPF"] = segredo(48)
	}
	if env["CLARINHA_ADMIN_EMAIL"] == "" {
		novos["CLARINHA_ADMIN_EMAIL"] = strings.ToLower(perguntar("E-mail de quem vai administrar o painel: "))
	}
	if env["CLARINHA_PORTA"] == "" {
		novos["CLARINHA_PORTA"] = escolherPorta()
	} else if !portaLivre(env["CLARINHA_PORTA"]) && !appRodando() {
		alt := escolherPorta()
		fmt.Printf("A porta %s está em uso por outro serviço (não vou interrompê-lo). Usando %s.\n", env["CLARINHA_PORTA"], alt)
		novos["CLARINHA_PORTA"] = alt
	}
	if len(novos) > 0 {
		return gravarEnv(novos)
	}
	return nil
}

func portaLivre(p string) bool {
	l, err := net.Listen("tcp", "127.0.0.1:"+p)
	if err != nil {
		return false
	}
	l.Close()
	return true
}

// 3000 conforme a especificação; se ocupada (ex.: instalação anterior), porta de homologação 3210+.
func escolherPorta() string {
	if portaLivre("3000") {
		return "3000"
	}
	for p := 3210; p < 3230; p++ {
		if s := fmt.Sprint(p); portaLivre(s) {
			fmt.Printf("Porta 3000 já está em uso; a Clarinha usará %s.\n", s)
			return s
		}
	}
	falhar(errors.New("nenhuma porta livre entre 3210 e 3229"))
	return ""
}

// ---------------------------------------------------------------- docker

func docker(args ...string) *exec.Cmd {
	c := exec.Command("docker", args...)
	c.Dir = base
	return c
}

func compose(args ...string) error {
	c := docker(append([]string{"compose", "-p", projeto}, args...)...)
	c.Stdout, c.Stderr = os.Stdout, os.Stderr
	return c.Run()
}

func composeSaida(args ...string) (string, error) {
	c := docker(append([]string{"compose", "-p", projeto}, args...)...)
	c.Stderr = os.Stderr
	out, err := c.Output()
	return strings.TrimSpace(string(out)), err
}

func verificarDocker() error {
	if err := docker("version", "--format", "{{.Server.Version}}").Run(); err != nil {
		return errors.New("Docker não respondeu. Abra o Docker Desktop, espere ficar verde e tente de novo")
	}
	if err := docker("compose", "version").Run(); err != nil {
		return errors.New("Docker Compose não encontrado (instale/atualize o Docker Desktop)")
	}
	return nil
}

func appRodando() bool {
	out, err := composeSaida("ps", "--status", "running", "-q", "app")
	return err == nil && out != ""
}

func aguardarSaude(porta string) error {
	fmt.Print("Aguardando a Clarinha responder")
	for i := 0; i < 90; i++ {
		r, err := http.Get("http://127.0.0.1:" + porta + "/saude")
		if err == nil {
			r.Body.Close()
			if r.StatusCode == 200 {
				fmt.Println(" pronto.")
				return nil
			}
		}
		fmt.Print(".")
		time.Sleep(2 * time.Second)
	}
	return errors.New("a Clarinha não respondeu em 3 minutos; veja `docker compose -p clarinha logs app`")
}

// ---------------------------------------------------------------- comandos

func iniciar() error {
	if err := verificarDocker(); err != nil {
		return err
	}
	if err := prepararEnv(); err != nil {
		return err
	}
	env := lerEnv()
	if err := compose("up", "-d", "--build"); err != nil {
		return err
	}
	if err := aguardarSaude(env["CLARINHA_PORTA"]); err != nil {
		return err
	}
	if _, err := composeSaida("exec", "-T", "app", "node", "src/cli.ts", "criar-admin", "--email", env["CLARINHA_ADMIN_EMAIL"]); err != nil {
		return err
	}
	fmt.Println("Clarinha iniciada em Dry Run (nada é enviado). Painel: http://localhost:" + env["CLARINHA_PORTA"])
	return abrirPainel()
}

func abrirPainel() error {
	env := lerEnv()
	if !appRodando() {
		return errors.New("a Clarinha não está rodando: use Iniciar")
	}
	url, err := composeSaida("exec", "-T", "app", "node", "src/cli.ts", "ingresso", "--email", env["CLARINHA_ADMIN_EMAIL"])
	if err != nil {
		return err
	}
	url = strings.TrimSpace(url[strings.LastIndex(url, "\n")+1:])
	fmt.Println("Abrindo o painel com ingresso descartável (vale 5 minutos, uma única vez).")
	var c *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		c = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	case "darwin":
		c = exec.Command("open", url)
	default:
		c = exec.Command("xdg-open", url)
	}
	if err := c.Start(); err != nil {
		fmt.Println("Não consegui abrir o navegador. Copie e cole este endereço:", url)
	}
	return nil
}

func status() error {
	if err := compose("ps"); err != nil {
		return err
	}
	env := lerEnv()
	r, err := http.Get("http://127.0.0.1:" + env["CLARINHA_PORTA"] + "/saude")
	if err != nil {
		fmt.Println("Painel: fora do ar")
		return nil
	}
	defer r.Body.Close()
	b := make([]byte, 200)
	n, _ := r.Body.Read(b)
	fmt.Println("Saúde:", string(b[:n]))
	return nil
}

func dirBackups() string {
	d := filepath.Join(base, "backups")
	_ = os.MkdirAll(d, 0o700)
	return d
}

func backup() (string, error) {
	arq := filepath.Join(dirBackups(), "clarinha-"+time.Now().Format("20060102-150405")+".dump")
	f, err := os.OpenFile(arq, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
	if err != nil {
		return "", err
	}
	defer f.Close()
	c := docker("compose", "-p", projeto, "exec", "-T", "db", "pg_dump", "-U", "clarinha", "-d", "clarinha", "-Fc")
	c.Stdout, c.Stderr = f, os.Stderr
	if err := c.Run(); err != nil {
		os.Remove(arq)
		return "", fmt.Errorf("backup falhou: %w", err)
	}
	fmt.Println("Backup gravado em", arq, "(guarde em local protegido; contém dados pessoais).")
	return arq, nil
}

func escolherBackup(args []string) string {
	if len(args) > 0 {
		return args[0]
	}
	ents, _ := filepath.Glob(filepath.Join(dirBackups(), "*.dump"))
	sort.Strings(ents)
	if len(ents) == 0 {
		return ""
	}
	padrao := ents[len(ents)-1]
	r := perguntar(fmt.Sprintf("Arquivo de backup [%s]: ", filepath.Base(padrao)))
	if r == "" {
		return padrao
	}
	if !filepath.IsAbs(r) {
		r = filepath.Join(dirBackups(), r)
	}
	return r
}

// Restauração testável: restaura numa base temporária, confere as tabelas e apaga a base temporária.
func verificarBackup(arq string) error {
	if arq == "" || !fileExists(arq) {
		return errors.New("backup não encontrado")
	}
	if err := compose("exec", "-T", "db", "sh", "-c", "dropdb -U clarinha --if-exists clarinha_verificacao && createdb -U clarinha clarinha_verificacao"); err != nil {
		return err
	}
	defer compose("exec", "-T", "db", "dropdb", "-U", "clarinha", "--if-exists", "clarinha_verificacao")
	if err := restaurarEm(arq, "clarinha_verificacao"); err != nil {
		return fmt.Errorf("o backup NÃO restaurou: %w", err)
	}
	out, err := composeSaida("exec", "-T", "db", "psql", "-U", "clarinha", "-d", "clarinha_verificacao", "-tAc",
		"select (select count(*) from schema_migracoes)||' migrações, '||(select count(*) from processos)||' processos, '||(select count(*) from clientes)||' clientes, '||(select count(*) from protocolos)||' protocolos'")
	if err != nil {
		return fmt.Errorf("o backup restaurou, mas a conferência falhou: %w", err)
	}
	fmt.Println("Backup verificado com restauração de teste:", out)
	return nil
}

func restaurarEm(arq, banco string) error {
	f, err := os.Open(arq)
	if err != nil {
		return err
	}
	defer f.Close()
	c := docker("compose", "-p", projeto, "exec", "-T", "db", "pg_restore", "-U", "clarinha", "-d", banco, "--no-owner", "--exit-on-error")
	c.Stdin, c.Stdout, c.Stderr = f, os.Stdout, os.Stderr
	return c.Run()
}

func restaurar(arq string) error {
	if err := verificarBackup(arq); err != nil {
		return err
	}
	if perguntar("Isto SUBSTITUI a base atual. Um backup de segurança será feito antes. Digite RESTAURAR para continuar: ") != "RESTAURAR" {
		return errors.New("restauração cancelada")
	}
	seg, err := backup()
	if err != nil {
		return err
	}
	fmt.Println("Backup de segurança:", seg)
	if err := compose("stop", "app"); err != nil {
		return err
	}
	if err := compose("exec", "-T", "db", "sh", "-c", "dropdb -U clarinha --maintenance-db=postgres --if-exists clarinha && createdb -U clarinha --maintenance-db=postgres clarinha"); err != nil {
		return err
	}
	if err := restaurarEm(arq, "clarinha"); err != nil {
		return err
	}
	if err := compose("start", "app"); err != nil {
		return err
	}
	fmt.Println("Restauração concluída. A Clarinha volta em Dry Run.")
	return nil
}

func demo() error {
	if !appRodando() {
		return errors.New("inicie a Clarinha primeiro")
	}
	fmt.Println("Carrega pessoas e processos FICTÍCIOS para demonstrar os fluxos offline.")
	if strings.ToLower(perguntar("Use só antes de conectar o Astrea. Continuar? (s/n): ")) != "s" {
		return nil
	}
	return compose("exec", "-T", "app", "node", "src/cli.ts", "semear-ficticio")
}

func apagarBase() error {
	if perguntar("Apaga TODOS os dados da Clarinha (banco e sessões). Um backup é feito antes. Digite APAGAR: ") != "APAGAR" {
		return errors.New("cancelado")
	}
	if _, err := backup(); err != nil {
		return err
	}
	return compose("down", "-v")
}

// ---------------------------------------------------------------- util

func perguntar(p string) string {
	fmt.Print(p)
	s, _ := entrada.ReadString('\n')
	return strings.TrimSpace(s)
}

func fileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

func falhar(err error) {
	fmt.Println("ERRO:", err)
	if runtime.GOOS == "windows" && len(os.Args) == 1 {
		perguntar("Pressione Enter para fechar.")
	}
	os.Exit(1)
}
