# Clarinha — atendimento pelo WhatsApp do escritório Alan Perin Advogados

A Clarinha atende, pelo WhatsApp exclusivo dela, os clientes do escritório de todas as áreas e as pessoas
interessadas em contratar. Ela explica andamentos simples, avisa sobre audiências e perícias, pede documentos
expressamente exigidos e encaminha ao setor certo tudo o que passar disso. Cada equipe atende no WhatsApp do
próprio setor.

Este é um **projeto novo e independente**: banco PostgreSQL próprio, projeto Docker Compose próprio (`clarinha`),
sem credenciais nem sessão de WhatsApp da instalação anterior.

> **Estado atual: fase offline.** Dry Run ligado, dados fictícios, nenhuma conexão real com Astrea, CRM ou WhatsApp.
> Veja [docs/RELATORIO-ACEITE.md](docs/RELATORIO-ACEITE.md) e [docs/DECISOES-PENDENTES.md](docs/DECISOES-PENDENTES.md).

## Instalação no Windows

1. O Docker do escritório é o **Docker Engine (docker-ce) no Ubuntu 24.04 dentro do WSL2**, sem Docker Desktop.
   O `Clarinha.exe` percebe isso sozinho (não há `docker.exe` no Windows) e chama o Docker pelo `wsl.exe`.
   Antes de iniciar, confira no Ubuntu:
   - `docker compose version` responde (pacote `docker-compose-plugin`);
   - o serviço está no ar (`sudo service docker start`, se não usar systemd);
   - seu usuário está no grupo `docker` (`sudo usermod -aG docker $USER` e, no Windows, `wsl --shutdown`).
   Se houver mais de uma distribuição no WSL e a do Docker não for a padrão, acrescente ao `.env`
   `CLARINHA_WSL_DISTRO=Ubuntu-24.04` (o nome aparece em `wsl -l -v`). Com Docker Desktop, nada disso é necessário.
2. Copie a pasta `clarinha` para o computador (ex.: `C:\Clarinha`) com o `Clarinha.exe` dentro dela.
3. Dê dois cliques em **`Clarinha.exe`** e escolha **1) Iniciar**. Na primeira vez o launcher:
   - cria o `.env` local a partir do `.env.example` e gera senhas fortes (banco e chave do CPF);
   - pergunta o e-mail de quem administra o painel;
   - usa a porta **3000**. Se ela já estiver ocupada no Windows ou publicada por outro contêiner do Docker
     (por exemplo, a instalação anterior), usa **3210** sem interromper o serviço que está lá;
   - sobe o banco, o Redis e o backend (`docker compose -p clarinha up -d --build`);
   - abre o painel com um **ingresso descartável** (vale 5 minutos e uma única vez).

Atalhos na pasta `scripts/`: `iniciar.bat`, `abrir-painel.bat`, `parar.bat`, `backup.bat`.
Pela linha de comando: `Clarinha.exe iniciar | painel | parar | status | backup | verificar-backup | restaurar | demo`.

### Demonstração offline

Com a Clarinha iniciada, escolha **8) Carregar dados FICTÍCIOS** e abra a aba **Simulador** do painel.
Telefones de teste: `+5567900000001` (Maria, trabalhista), `…02` (João, cível), `…03` (Ana, previdenciário),
`…04` (Pedro, INSS administrativo), `…05` (José, homônimo) e `…06` (Carla, dois processos). As respostas aparecem
como **prévias**: nada é enviado. Use os dados fictícios só antes de conectar o Astrea
(`Clarinha.exe apagar-base` faz um backup e limpa tudo).

## Segurança operacional

- **Dry Run** liga na instalação e em **todo reinício**. Em Dry Run nada é enviado a clientes, setores ou outros números.
- A saída real exige **tudo isto ao mesmo tempo**: `CLARINHA_PERMITIR_ENVIO_REAL=sim` no `.env` do computador,
  Dry Run desligado por administrador com a frase "AUTORIZADO PELO ESCRITORIO", números de setor validados e
  **modo autônomo** ligado. Sem a variável do `.env`, nenhum transporte real é sequer criado.
- **Parada de emergência**: qualquer pessoa do painel ativa; só administrador desativa. Bloqueia todos os envios.
- Só o backend é publicado, e só em `127.0.0.1`. Banco e Redis ficam numa rede interna sem saída.
- Segredos só no `.env` local (fora do Git e da imagem Docker). Nunca cole chaves em chat ou e-mail.
- O CPF é guardado só como hash (HMAC com chave local) e os 2 últimos dígitos. Mensagens têm o CPF mascarado.
- Painel com sessão curta (30 min), ingresso de uso único, proteção CSRF e permissões por papel
  (administrador, supervisor, atendente). Toda alteração de setor, rota, vínculo ou modo fica na **auditoria**.

## Backup e restauração

- **Backup:** `Clarinha.exe backup` grava `backups/clarinha-AAAAMMDD-HHMMSS.dump` e **verifica automaticamente**:
  restaura o arquivo numa base temporária, confere as tabelas e apaga a base temporária.
- **Verificar um backup antigo:** `Clarinha.exe verificar-backup [arquivo]`.
- **Restaurar:** `Clarinha.exe restaurar [arquivo]`. Verifica o arquivo, pede a palavra RESTAURAR, faz um backup de
  segurança da base atual, para o backend, restaura e reinicia (em Dry Run).
- A pasta `backups/` contém dados pessoais: guarde-a em local protegido, com acesso restrito.

## Ativação (seção 10, nesta ordem, só com autorização)

1. Demonstrar os fluxos offline (simulador) ao escritório.
2. Revogar as chaves expostas e criar credenciais novas (Astrea e CRM).
3. **Astrea:** preencher `ASTREA_CLIENT_ID` e `ASTREA_CLIENT_SECRET` no `.env`, reiniciar, clicar em
   **Conexões → Autorizar no navegador**, depois em **Importação inicial**. A carga inicial não dispara avisos:
   compromissos futuros vão para revisão. Conferir campos, rotas e contagens por área. Ver [docs/ASTREA.md](docs/ASTREA.md).
4. Configurar o mapa **etiqueta do Astrea → setor** e os vínculos locais de telefone e CPF.
5. Validar os números de destino com o escritório e marcá-los no painel.
6. **CRM Perin** (canal escolhido, sem Evolution API): criar um token só para a Clarinha em
   **Configurações › API Tokens** do CRM, colocá-lo em `CRM_API_KEY` no `.env` e ligar `CRM_RECEBER=sim`.
   - **Envio:** `mensagem.enviar` pelo setor do número da Clarinha (descoberto por `setores.listar`), assinado
     "Clarinha". O número precisa aparecer como setor **conectado** no CRM.
   - **Recebimento:** o CRM não envia webhooks a integrações. A Clarinha consulta `conversas.listar` do setor dela a
     cada 15 s (`CRM_INTERVALO_SEG`) e lê as mensagens novas com `conversa.ver`. Não precisa de túnel nem de
     endereço público. Na primeira consulta ela marca o início e não responde ao que chegou antes.
   - **Convivência com o Muse / atendentes:** se alguém (o Muse ligado ao CRM ou um atendente) respondeu a conversa
     pelo CRM nos últimos 30 min (`CLARINHA_CEDER_MIN`, 0 desliga), a Clarinha fica calada nessa conversa e registra
     um alerta informativo no painel. Mensagens com autor "Clarinha" ou com texto que ela mesma enviou não contam.
   - **Papel da Clarinha (`CLARINHA_PAPEL`):** `apresentar` (padrão do compose) = ela só identifica o cliente e
     apresenta o processo (fase/andamento/agenda). Leads, dúvidas, pedidos de atendente e tudo que antes virava
     encaminhamento ficam com o Muse/atendentes no CRM: sem protocolo, sem aviso aos setores, sem "vou encaminhar".
     Ela registra o alerta informativo "repasse_muse" e fica calada na conversa por 12 h. `completo` = fluxo antigo.
   - **Teste de envio:** com `CLARINHA_NUMERO_TESTE` no `.env`, `docker compose -p clarinha exec app node src/cli.ts testar-envio --numero <o mesmo número>`
     manda uma única mensagem real só para esse número, sem mexer no Dry Run.
   - **Piloto:** `CLARINHA_NUMEROS_LIBERADOS=+5567...,+5567...` no `.env` faz só esses clientes receberem respostas
     reais com o Dry Run ligado. Setores e os demais clientes continuam em prévia; a parada de emergência vale também.
   - **Identificação por nome completo + CPF:** o Astrea não guarda CPF nem telefone. A Clarinha acha o cliente pelo nome
     no Astrea e confere o CPF no contato do CRM **deste celular** (campo CPF), exigindo que o nome desse contato seja
     o mesmo do Astrea. Se conferir, o celular fica ligado ao cliente (`crm_conferido`). Sem CPF no CRM, vai para a equipe.
   - A Clarinha **não altera nada no CRM**: só lê conversas e envia mensagens pela API. Nenhuma configuração do CRM
     precisa mudar.
7. Testar o fluxo completo **ainda em Dry Run**.
8. Só com autorização expressa do escritório: `CLARINHA_PERMITIR_ENVIO_REAL=sim`, desligar o Dry Run e ligar o modo
   autônomo. A Clarinha nunca desliga o Dry Run sozinha.

## Desenvolvimento

```bash
npm ci
npm run typecheck
./scripts/testes.sh      # PostgreSQL descartável em Docker + 87 testes de aceite, sem rede externa
```

Requer Node.js 22.18 ou mais novo (o código TypeScript roda direto, sem etapa de build).

| Pasta | Conteúdo |
|---|---|
| `src/atendimento/` | Conversa, identificação, encaminhamento, andamentos, agenda, documentos, fila de saída, modelos de resposta e validador |
| `src/integracoes/` | Astrea (Device Code), sincronização, CRM Perin (envio e recebimento por consulta), transportes, dados fictícios |
| `src/http/` | Servidor, painel, autenticação |
| `painel/` | Painel em pt-BR (sem bibliotecas externas) |
| `migrations/` | Esquema do banco |
| `launcher/` | Código do `Clarinha.exe` (Go). Compilar: `GOOS=windows GOARCH=amd64 go build -o ../dist/Clarinha.exe .` |
| `tests/` | Testes de aceite da seção 9 e testes unitários |
| `docs/` | Relatório de aceite, decisões pendentes, campos do Astrea |

### Como a Clarinha decide

- O texto do cliente é dado não confiável: nunca muda permissões, modo ou destino. A classificação é determinística
  (sem IA externa). Toda mensagem ao cliente sai de um **modelo aprovado** e passa por um **validador** que barra
  títulos proibidos, valores, CPF, teor de sentença e pedidos de PIX ou senha.
- Encaminhamento = protocolo + **duas mensagens independentes na mesma transação** (cliente e setor), com status
  separados: prévia, pendente, aceito pelo provedor, entregue, falha, assumido e resolvido. Uma falha repete só a
  mensagem que falhou.
- Antes de cada envio real a fila confere de novo: modo, parada, destino, bloqueio, pausa, transferência ativa e
  versão do evento.
