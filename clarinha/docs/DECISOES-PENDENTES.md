# Decisões pendentes do escritório

Nada abaixo bloqueia a demonstração offline. Tudo bloqueia a operação autônoma real.

## Credenciais e segurança

1. **Revogar as chaves expostas.** A chave da API do CRM e a chave secreta do Astrea foram enviadas por chat.
   A especificação manda revogá-las. Crie chaves novas e coloque-as **apenas** no `.env` do computador da Clarinha.
   Elas não estão no código, nos commits nem no PR.
2. **Token do CRM só para a Clarinha** (Configurações › API Tokens), para poder revogá-lo sem afetar outras
   integrações. Atenção: pela documentação do CRM, o token da API pública enxerga as conversas de **todos** os
   setores. A Clarinha só consulta o setor dela, mas o token em si não tem essa limitação.

## Canal do WhatsApp (CRM)

3. **Endereço do CRM:** `https://crm.alanperinadvogados.com.br/functions/v1/cw-api` (documentação "API do CRM Perin").
4. **Recebimento por consulta, não por webhook.** O CRM não oferece webhook a integrações; a Clarinha consulta o setor
   dela a cada 15 s. Não precisa de túnel. Nada é alterado no CRM (decisão do escritório). Se o setor tiver resposta automática no CRM,
   o cliente pode receber as duas saudações; fica a critério do escritório.
5. **Envio fora de conversa aberta.** O CRM conecta os números pela uazapi (WhatsApp Web), então não há modelo
   aprovado da Meta, mas há **risco de bloqueio do número** em avisos iniciados pelo escritório para quem nunca
   escreveu. A Clarinha envia um por vez e só o que o escritório aprovar; confirme se aceita esse risco.
6. **Quem atende o número da Clarinha no CRM.** Pela especificação, ninguém responde como Clarinha. Sugestão: o
   e-mail de atendimento informado entra no painel como **atendente** (acompanha e assume protocolos) e a caixa da
   Clarinha no CRM fica sem resposta manual.
7. **Evolution API removida** por decisão do escritório: todo envio e recebimento passa pela API do CRM.
   As mensagens saem com o cabeçalho "*Clarinha*" (campo `autor` do CRM); conversas novas ficam atribuídas a quem
   criou o token.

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
