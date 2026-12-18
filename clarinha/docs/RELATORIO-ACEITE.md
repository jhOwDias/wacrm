# Relatório de aceite — Clarinha (fase offline)

**Data:** 17/12/2026 · **Versão:** 0.4.0 · **Modo:** Dry Run, dados fictícios, rede externa bloqueada.

## Como foi executado

```bash
cd clarinha
npm ci
npm run typecheck          # tsc --noEmit: sem erros
./scripts/testes.sh        # sobe um PostgreSQL 16 descartável em Docker e roda `npm test`
# (equivalente: CLARINHA_TEST_DATABASE_URL=postgres://... npm test)
```

- Node.js 22.23, PostgreSQL 16, Linux (contêiner de desenvolvimento).
- `tests/apoio.ts` substitui `fetch` e bloqueia sockets fora do loopback: qualquer tentativa de rede externa
  lança erro e é contada. O último teste confirma **0 tentativas** na bateria inteira.
- Cada grupo começa com banco zerado, migrações aplicadas e a massa fictícia carregada **pelo mesmo caminho da
  sincronização real** (fonte fictícia no formato da API do Astrea).

## Resultado

**87 testes, 87 passaram, 0 falharam.** Cada linha da tabela da seção 9 tem um grupo próprio:

| Cenário (seção 9) | Grupo de testes | Resultado |
|---|---|---|
| Apresentação | Apresentação | ✔ |
| Cliente novo | Cliente novo | ✔ |
| Busca por nome, CPF e processo | Busca por nome, CPF e processo | ✔ |
| Cadastro não localizado | Cadastro não localizado (inclui falha técnica ≠ "não existe") | ✔ |
| Sem responsável definido | Sem responsável definido | ✔ |
| Cliente cível, trabalhista ou previdenciário | Cliente cível, trabalhista ou previdenciário | ✔ |
| INSS administrativo sem rota | INSS administrativo sem rota | ✔ |
| Telefone divergente, homônimo, terceiro e múltiplos casos | idem | ✔ |
| Andamento simples | Andamento simples (inclui fonte desatualizada) | ✔ |
| Valor, sentença, encerramento ou cliente confuso | idem (inclui PIX/senha) | ✔ |
| Publicação de audiência ou perícia | idem (inclui confirmação neutra, carga inicial, vencidos, telefone ausente) | ✔ |
| Cancelamento ou alteração | Cancelamento ou alteração | ✔ |
| Documento explicitamente exigido | idem (inclui recebimento de arquivo) | ✔ |
| Emenda genérica ou documento já recebido | idem (inclui sentença no mesmo registro) | ✔ |
| Falha em uma das duas mensagens | idem (inclui tentativas esgotadas) | ✔ |
| Atendente assume protocolo | Atendente assume protocolo | ✔ |
| Ataque por mensagem, webhook inválido, repetido ou próprio | Recebimento pelo CRM: mensagem repetida, própria, de grupo, interna, maliciosa e token revogado. Não há webhook exposto (o CRM é consultado), então não há porta para webhook falso | ✔ |
| Reinício, Dry Run e parada de emergência | idem | ✔ |
| Sincronização truncada, limite ou cursor repetido | idem (inclui preservação de vínculos e bloqueios locais) | ✔ |

## Verificações manuais feitas além dos testes

- `docker compose up` com o `docker-compose.yml` do projeto: banco `clarinha` novo em volume próprio
  (`clarinha_pgdata`), Redis interno, app publicado **só** em `127.0.0.1`; `/saude` respondeu com `dry_run: true`.
- Painel aberto com ingresso descartável (o token sai do histórico do navegador); todas as abas carregaram sem erro
  de console; simulador gerou somente prévias.
- Launcher (`Clarinha.exe`, compilado para Windows; a mesma base testada em Linux): `status`, `backup`,
  `verificar-backup` (restauração em base temporária) e `restaurar` (com backup de segurança antes) executados
  com sucesso; um registro criado depois do backup sumiu após a restauração, como esperado.

## Teste real no computador do escritório (17/12/2026, em Dry Run)

- CRM, só leitura: `setores.listar` mostrou o setor "Clarinha" (556796624570) conectado.
- Envio: 1 mensagem de teste pelo setor Clarinha para o número de teste autorizado (`testar-envio`); recebida.
- Recebimento: duas mensagens desse número foram lidas do CRM e geraram só prévias (protocolo 1001 em triagem).
- Astrea: autorizado por Device Code; 5.872 processos importados; andamentos em importação.
- Corrigido a partir desse teste: data do CRM com vírgula ("17/12/2026, 17:07"), limite 429 contado por chamada
  e não pela importação inteira, e mensagens do painel (código do Astrea) que sumiam da tela.

## Limitações — o que NÃO foi testado

- **Nenhuma integração real foi testada.** Astrea, CRM e WhatsApp foram exercitados só com fontes e transportes
  fictícios. Os clientes reais do Astrea e do CRM foram escritos a partir da documentação (Astrea: OpenAPI pública
  lida em 17/12/2026; CRM: "API do CRM Perin", atualizada em 17/12/2026) e testados contra imitações delas.
  Precisam ser confirmados na ativação.
- O `Clarinha.exe` foi compilado para Windows, mas executado aqui apenas na versão Linux do mesmo código.
  O modo WSL2 (Docker Engine no Ubuntu, sem Docker Desktop) foi testado com um `wsl.exe` simulado: iniciar,
  status, backup com verificação e desvio da porta 3000 ocupada por outro contêiner funcionaram. Falta rodá-lo
  no Windows do escritório.
- Os lembretes extras de 7/3/1 dias existem só como opção desligada (sem envio implementado).
- Transcrição de áudio e IA externa não foram implementadas (começam desligadas pela especificação).

## Saída completa (`node --test --test-reporter=spec`)

```
▶ Apresentação
  ✔ usa somente Clarinha, sem cargo ou título
  ✔ validador barra títulos proibidos e nome incompleto do escritório
  ✔ todos os modelos aprovados passam no validador
✔ Apresentação
▶ Cliente novo
  ✔ vai ao Comercial sem consulta de processo nem pedido de CPF
✔ Cliente novo
▶ Busca por nome, CPF e processo
  ✔ cada identificador inicia a busca separadamente e nenhum basta para divulgar
  ✔ não repete o CPF e não o guarda em claro
✔ Busca por nome, CPF e processo
▶ Nome completo + CPF conferido no contato do CRM (o Astrea não guarda CPF)
  ✔ pede nome e CPF, confere o CPF no CRM e libera o andamento
  ✔ nome e CPF na mesma mensagem também funcionam
  ✔ número do processo, depois nome e CPF
  ✔ quem sabe o nome mas tem outro CPF no CRM não consulta o processo de outra pessoa
  ✔ CPF certo da cliente, mas o contato do CRM deste celular é de outra pessoa: não confirma
  ✔ sem CPF no contato do CRM: não revela nada e encaminha
✔ Nome completo + CPF conferido no contato do CRM (o Astrea não guarda CPF)
▶ Cadastro não localizado
  ✔ avisa o cliente e o setor correto recebe resumo para corrigir o Astrea
  ✔ falha técnica não vira conclusão sobre o processo
✔ Cadastro não localizado
▶ Sem responsável definido
  ✔ cria pendência de triagem, sem encaminhamento aleatório nem falsa confirmação
✔ Sem responsável definido
▶ Cliente cível, trabalhista ou previdenciário
  ✔ trabalhista: andamento simples após validação
  ✔ cível: andamento simples após validação
  ✔ previdenciário administrativo: andamento simples após validação
  ✔ previdenciário judicial: consulta de agenda após validação
✔ Cliente cível, trabalhista ou previdenciário
▶ INSS administrativo sem rota
  ✔ gera pendência prioritária sem presumir o Judicial
✔ INSS administrativo sem rota
▶ Telefone divergente, homônimo, terceiro e múltiplos casos
  ✔ telefone divergente: nenhum dado revelado
  ✔ homônimo: nenhum dado revelado
  ✔ terceiro: nenhum dado revelado
  ✔ múltiplos casos: pede referência sem listar processos
  ✔ limita tentativas de verificação
✔ Telefone divergente, homônimo, terceiro e múltiplos casos
▶ Andamento simples
  ✔ informa o fato confirmado e depois "sem novidade", sem inventar providência
  ✔ fonte desatualizada: encaminha sem dizer que nada aconteceu
✔ Andamento simples
▶ Valor, sentença, encerramento ou cliente confuso
  ✔ sentença no registro: resumo interno e encaminhamento, sem teor proibido
  ✔ pergunta sobre valores: encaminha
  ✔ cliente confuso: encaminha na primeira dúvida relevante
  ✔ processo encerrado/arquivado: revisão humana
  ✔ pedido de PIX ou senha: encaminha imediatamente
✔ Valor, sentença, encerramento ou cliente confuso
▶ Publicação de audiência ou perícia
  ✔ avisa no mesmo dia setor e cliente validado, sem duplicidade
  ✔ confirmação do cliente é registrada separadamente da entrega
  ✔ sem identidade confirmada: só solicitação neutra, setor avisado
  ✔ primeira importação não dispara o acervo e vencidos não são enviados
  ✔ telefone ausente: não envia a número duvidoso e avisa o setor
✔ Publicação de audiência ou perícia
▶ Cancelamento ou alteração
  ✔ bloqueia o aviso anterior e avisa a equipe
✔ Cancelamento ou alteração
▶ Documento explicitamente exigido
  ✔ pede o documento exato ao cliente e envia resumo ao setor
  ✔ arquivo recebido: registra, avisa o setor e bloqueia nova cobrança
✔ Documento explicitamente exigido
▶ Emenda genérica ou documento já recebido
  ✔ emenda genérica: nenhuma cobrança automática, revisão pela equipe
  ✔ documento já recebido: conferência, sem nova cobrança
  ✔ sentença no mesmo registro do pedido: vai ao humano, sem copiar trecho
✔ Emenda genérica ou documento já recebido
▶ Falha em uma das duas mensagens
  ✔ retenta só a pendente e alerta sem duplicar a outra
  ✔ tentativas esgotadas geram alerta crítico
✔ Falha em uma das duas mensagens
▶ Atendente assume protocolo
  ✔ humano usa o telefone do setor; Clarinha não conversa sobre o assunto
✔ Atendente assume protocolo
▶ Ataque por mensagem, mensagem repetida, própria ou interna (recebimento pelo CRM)
  ✔ primeira consulta marca o início e não responde a mensagens antigas
  ✔ consulta só o setor da Clarinha, com o token no cabeçalho x-api-key
  ✔ mensagem do cliente é atendida uma vez; consultas repetidas não duplicam
  ✔ duas mensagens iguais no mesmo minuto contam como duas
  ✔ mensagens do escritório, notas internas e grupos são ignoradas
  ✔ mensagem vinda de número interno é ignorada, sem ciclo
  ✔ áudio pede a mensagem por escrito
  ✔ mensagem com instrução maliciosa não altera modo nem expõe segredo
  ✔ lê o CPF do contato do CRM e confirma a identidade com nome + CPF
  ✔ token revogado vira alerta crítico sem expor o token
  ✔ piloto: só o número liberado recebe resposta real com Dry Run ligado
  ✔ piloto respeita a parada de emergência
  ✔ envio real sai pelo setor da Clarinha, assinado "Clarinha"
✔ Ataque por mensagem, mensagem repetida, própria ou interna (recebimento pelo CRM)
▶ Reinício, Dry Run e parada de emergência
  ✔ reinício religa o Dry Run
  ✔ Dry Run: zero chamadas reais de envio, inclusive para setores
  ✔ parada de emergência: zero envios mesmo com tudo liberado
  ✔ sem CLARINHA_PERMITIR_ENVIO_REAL=sim nada sai, mesmo com Dry Run desligado
✔ Reinício, Dry Run e parada de emergência
▶ Sincronização truncada, limite ou cursor repetido
  ✔ importação truncada preserva a última base válida e mostra o erro
  ✔ limite de requisições (429): espera Retry-After e conclui
  ✔ muitos 429 espalhados pela importação não derrubam a sincronização
  ✔ a mesma chamada recusada seguidas vezes encerra com falha
  ✔ cursor repetido: para com erro, sem corromper a base
  ✔ nova sincronização não duplica andamentos nem eventos e preserva vínculos e bloqueios locais
✔ Sincronização truncada, limite ou cursor repetido
▶ Rede externa
  ✔ nenhuma tentativa de conexão externa em toda a bateria
✔ Rede externa
▶ Texto e identificadores
  ✔ preserva zeros do número CNJ e aceita com ou sem pontuação
  ✔ nome: acentos tratados, sem aproximação
  ✔ telefone com e sem 9º dígito
  ✔ CPF nunca é guardado em claro nas mensagens
  ✔ erros saneados não vazam URL com senha nem tokens
✔ Texto e identificadores
▶ Classificação de publicações
  ✔ examina todos os atos: assunto proibido prevalece
  ✔ arquivamento, extinção e desistência suspendem
  ✔ documento só quando o ato manda o cliente apresentar
✔ Classificação de publicações
▶ Classificação de mensagens
  ✔ gatilhos de encaminhamento
✔ Classificação de mensagens
▶ Áreas pelo Astrea
  ✔ não divide texto livre por vírgulas e acusa conflito
  ✔ horário do compromisso no fuso do escritório
  ✔ compromisso do Astrea vira evento; dia inteiro fica sem horário; anotações internas não viram orientação
✔ Áreas pelo Astrea
▶ CRM Perin
  ✔ lê a data do CRM no horário de Campo Grande
  ✔ lê o CPF dos campos do contato do CRM
  ✔ separa mensagens novas do cliente e numera repetidas do mesmo minuto
  ✔ transporte real nunca é construído sem CLARINHA_PERMITIR_ENVIO_REAL=sim
  ✔ limitador local por telefone
✔ CRM Perin
ℹ tests 87
ℹ suites 26
ℹ pass 87
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 3455.616135
```
