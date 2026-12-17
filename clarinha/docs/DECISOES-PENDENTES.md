# Decisões pendentes do escritório

Nada abaixo bloqueia a demonstração offline. Tudo bloqueia a operação autônoma real.

## Credenciais e segurança

1. **Revogar as chaves expostas.** A chave da API do CRM e a chave secreta do Astrea foram enviadas por chat.
   A especificação manda revogá-las. Crie chaves novas e coloque-as **apenas** no `.env` do computador da Clarinha.
   Elas não estão no código, nos commits nem no PR.
2. **Chave nova do CRM com escopo mínimo:** `messages:send`, `contacts:read` e `webhooks:manage`.

## Canal do WhatsApp (CRM)

3. **Endereço do CRM** (`CRM_URL`): ainda não informado.
4. **Webhook do CRM precisa de https público.** O CRM recusa entregar a `localhost` ou à rede interna, e a Clarinha
   só escuta em `127.0.0.1`. Opções: túnel (Cloudflare Tunnel, por exemplo) apontando só para `/webhook/crm`,
   ou um servidor com endereço público. Sem isso a Clarinha envia, mas não recebe.
5. **Janela de 24 horas do WhatsApp oficial.** Se o número da Clarinha no CRM usa a API oficial da Meta, avisos
   iniciados pelo escritório (audiência, perícia, documento) fora da janela de 24 h exigem **modelo aprovado**.
   Precisamos dos modelos aprovados ou da confirmação de que o CRM permite o envio.
6. **Quem atende o número da Clarinha no CRM.** Pela especificação, ninguém responde como Clarinha. Sugestão: o
   e-mail de atendimento informado entra no painel como **atendente** (acompanha e assume protocolos) e a caixa da
   Clarinha no CRM fica sem resposta manual.
7. A integração alternativa por WhatsApp Web (Evolution API, perfil `whatsapp` do Compose) continua no projeto,
   desligada. É **não oficial** e pode desconectar ou causar banimento. Só seria usada com decisão expressa.

## Rotas e setores

8. **Testar e validar os 5 números** de destino (Comercial, Previdenciário Judicial, Cível, Trabalhista,
   Previdenciário Administrativo) e marcá-los como validados no painel. O Dry Run não desliga antes disso.
9. **Previdenciário Administrativo:** a tabela da seção 2 traz o número (67) 99120-0075, mas o parágrafo de decisões
   pendentes diz que ele não foi indicado. Ficou cadastrado e roteado; confirme.
10. **Outras áreas** (família, consumidor, tributário…) e **triagem sem setor**: hoje sem destino, geram pendência
    interna prioritária. Defina se haverá setor ou número.

## Astrea

11. **Etiquetas → setor.** A API não informa o setor. Precisamos da lista exata de etiquetas usadas no Astrea e do
    setor de cada uma. Sem isso, todo processo fica "sem setor" e cai em triagem.
12. **Vínculo local de telefone e CPF.** A API não traz CPF nem telefone. Defina quem cadastra e revisa esses vínculos
    no painel (ou se haverá importação de planilha revisada).
13. **Homônimos.** O Astrea identifica clientes só pelo nome. Duas pessoas com o mesmo nome viram um cadastro só.
    A Clarinha nunca revela dados sem conferir telefone vinculado + outra informação, mas a separação de homônimos
    precisa de regra do escritório.
14. **Perícias e processos administrativos:** confirmar como são cadastrados (título "Perícia"? `caseType` "Caso"?).
15. Autorizar a **conexão real ao Astrea** (seção 10) e indicar a pessoa que fará a autorização no navegador.

## Operação

16. **Canal aprovado para documentos sensíveis** (texto atual: "WhatsApp do setor que acompanha seu processo").
17. **Prazos:** setor assumir protocolo (120 min), confirmação do cliente (24 h), "evento próximo" (48 h),
    expiração da confirmação de identidade (15 min), fonte desatualizada (48 h). Todos editáveis.
18. **Retenção:** mensagens apagadas após 180 dias (prévias de Dry Run e registros de webhook após 30 dias). Confirme o prazo.
19. **Papéis do painel:** quem é administrador, supervisor e atendente.
20. **IA externa, transcrição de áudio e relatórios por WhatsApp:** desligados. Nenhum dado identificável vai a
    provedor externo sem aprovação.
21. **Lembretes extras (7/3/1 dias):** opcionais, desligados e ainda sem envio implementado. Decida se serão usados.
22. **Disponibilidade:** um PC desligado, suspenso ou sem internet não garante aviso no mesmo dia. Decida se a
    Clarinha ficará num computador sempre ligado ou num servidor.
