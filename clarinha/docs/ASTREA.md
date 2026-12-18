# Astrea: o que a API expõe e como a Clarinha usa

Fonte: referência pública da API (https://docs.api.astrea.net.br/, OpenAPI lida em 17/12/2026).
**Nada aqui foi testado contra a conta real.** Na ativação, confirme os campos com dados de teste autorizados.

## Autenticação

- OAuth2 Device Authorization Grant (RFC 8628): `POST /auth/device`, depois polling em `POST /token`
  (corpo `application/x-www-form-urlencoded`). Escopos: `lawsuit:read historical:read calendar:read`.
- `client_id` e `client_secret` são gerados **dentro do Astrea** por usuário. Token `client_credentials` não serve.
- `access_token` vale 600 s. `refresh_token` vale 30 dias e é **rotativo** (cada renovação invalida o anterior).
- Na Clarinha: o administrador clica **Conexões → Autorizar no navegador**, abre o link do Astrea e confirma o código.
  O access token fica só em memória; o refresh token fica cifrado (AES-256-GCM) no volume `clarinha_dados`.
  Nenhum token vai para logs, código ou URL do navegador.

## Recursos usados

| Necessidade | Rota | Observações |
|---|---|---|
| Processos | `POST /v1/api/lawsuits/query` | Ordem fixa por última movimentação. Filtro `movement {moved, from}` usado na sincronização incremental. |
| Andamentos | `POST /v1/api/lawsuits/{id}/historicals/query` | Um processo por vez. Descrição cortada em 100 bytes na lista: o texto inteiro vem de `GET .../historicals/{id}`. |
| Compromissos | `POST /v1/api/calendar-activities/query` | Um `activityType` por consulta (`HEARING`, `EVENT`). `timeStart` no fuso do escritório; `allDay` sem horário. |

Paginação: envelope `{ items, nextCursor }`, máximo 100 por página, cursor opaco que vale 15 min e é amarrado à
consulta (mudar qualquer filtro dá `INVALID_CURSOR`). Limite de taxa: `429` com `Retry-After`.

A sincronização da Clarinha: grava cada página numa área de preparação e só aplica na base principal quando a
lista inteira chega (importação truncada não substitui a última base válida); respeita `Retry-After`; detecta
cursor repetido, cursor expirado (recomeça do início, sem duplicar) e página vazia sem progresso; trata `401`
como autorização a refazer; limita a concorrência dos históricos (padrão 2).

## Campos que a API NÃO expõe (e a alternativa adotada)

| Necessidade da especificação | Situação na API | Alternativa na Clarinha |
|---|---|---|
| CPF do cliente | Não existe | Vínculo local revisado no painel (guardado só como hash + 2 últimos dígitos) |
| Telefone do cliente | Não existe | Vínculo local revisado no painel (marcado como verificado, com auditoria) |
| Identificador do cliente | `customers[]` só tem `name` | Cliente identificado pelo nome normalizado. **Risco de homônimos** (ver decisões pendentes) |
| Setor/equipe responsável | Não existe; há `tags[]` e `responsible.name` | Mapa **etiqueta exata → setor**, configurado pelo administrador. Sem etiqueta mapeada = sem setor. Duas = conflito, revisão humana |
| Processo administrativo | Não há campo próprio | `caseType = CASE` ou etiqueta mapeada ao Previdenciário Administrativo (a confirmar) |
| Perícia | Não há tipo próprio | `HEARING`/`EVENT` cujo título contém "perícia" (a confirmar) |
| Momento em que o Astrea disponibilizou a publicação | Não existe | Campo `primeira_disponibilidade` fica vazio; guardamos a data do andamento e a hora de detecção |
| Publicações como recurso separado | Não há rota própria; andamentos têm `type = CLIPPING` | Andamentos `CLIPPING` são tratados como publicação |
| Referências administrativas (NB/protocolo INSS) | Não existe | Cadastro local no processo |

Valores (`amounts`) só aparecem para usuário administrador do Astrea e **nunca** são lidos nem guardados pela Clarinha.
