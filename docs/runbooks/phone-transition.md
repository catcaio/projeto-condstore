# Ensaio de transição e reversão da identidade telefônica

Escopo da P0 #449. Use apenas dados sintéticos e MySQL descartável em loopback. O ensaio não autoriza implantação, migração ou expurgo.

## Antes de começar

- Mantenha suspensos o backfill e as rotinas de exclusão e retenção. O job interno da Central do Comprador usa um bloqueio próprio e alcança registros de organizações por prazo. Ele exige avaliação separada.
- Confira o destino de `DATABASE_URL` sem imprimir a URL. Isole o ambiente de serviços externos e use chaves exclusivas do ensaio para cifragem, leitura legada e identidade v1.
- Prepare dois tenants com o mesmo número sintético. Inclua uma identidade com um contato, conversa, mensagem, evento de funil e negativa legada. Acrescente um número com dois contatos e uma origem ilegível. Não associe automaticamente contatos de organizações distintas.

### Backfill legado suspenso

Não acione o POST interno de backfill telefônico. Ele exige autorização de jobs e usa bloqueio próprio, mas seleciona lotes de vários tenants. Em `src/modules/jobs/backfillPhonePii.ts`, a leitura e a escrita de mensagens ainda dependem de `from_phone`. O esquema atual e o snapshot 0083 contêm `from_phone_hash`, sem a coluna de origem esperada. Um hash não permite recuperar o telefone. Antes de retomar, valide a origem cifrada, o escopo por tenant e a atualização conjunta das referências em ambiente descartável.

## Conferência por tenant

1. Execute `npx vitest run src/modules/privacy/phone-transition.test.ts src/modules/privacy/rollback.test.ts`. A simulação em memória aplica apenas referências verificadas e mantém as decisões nas chaves originais.
2. Com `LGPD_TENANT_ID` definido para um tenant sintético, rode `npx tsx scripts/phone-transition-dry-run.ts` duas vezes sobre o mesmo estado. Compare somente os totais. O script lê o conjunto inteiro do tenant e não escreve. Meça memória e duração antes de ampliar o volume.
3. Na fixture de reversão, espere 1 referência atual, 4 pendentes, 1 grupo em conflito, 1 origem irrecuperável e 1 grupo revogado. Após simular a mudança das três referências legadas de contato, conversa e mensagem, espere 4 atuais e 1 pendente. A negativa legada permanece pendente. A segunda passagem não altera registros.
4. Qualquer pendência, conflito, erro de consulta ou origem irrecuperável bloqueia a retenção. Revise vínculos e histórico individualmente. Não derive um aceite de uma tentativa bloqueada.
5. Confira na exportação o histórico de consentimento e as mensagens da conversa vinculada ao mesmo tenant. No expurgo por telefone, distinga mensagens de transporte (`messages`) e eventos do funil de `conversationMessages` e logs de consentimento. Estes últimos permanecem preservados, com prazo a definir. Não anuncie exclusão integral. Uma falha vetorial após commit SQL exige reconciliação separada.

## Reversão

Interrompa os escritores em caso de divergência. Antes da primeira escrita v1, é possível reverter o código. Após essa escrita, mantenha leitores de ambas as versões e as chaves correspondentes. Não misture versões de escritores.

No ensaio descartável, registre em memória tenant, tabela, identificador e valores anterior e novo de cada referência, inclusive `from_phone_hash` de mensagens. Em transação, confira o vínculo atual e restaure somente referências que ainda correspondam ao valor esperado. Se qualquer referência divergir, reverta a transação inteira e investigue. Preserve decisões, logs e revogações posteriores. Não restaure linhas excluídas.

Compare os vínculos com o estado inicial, confirme que o segundo tenant não mudou e repita a simulação. Uma negativa adicional em v1 deve continuar presente mesmo após restaurar os vínculos. Mantenha a operação suspensa até reconciliar totais, testar leitores e escritores em conjunto e obter aprovação humana.

## Conferência de concorrência

Use o MySQL efêmero criado pelo workflow de cobertura. O mesmo servidor em loopback precisa conter o banco descartável `cas_test` e o banco separado `privacy_test`, com o esquema Drizzle atual. Com `TEST_DATABASE_URL` apontando exclusivamente a esse `cas_test`, rode `npx vitest run phone-mysql.test.ts`. As fixtures usam tenants aleatórios. O servidor deve ser descartado após o ensaio.

A rota de exclusão por telefone responde com HTTP 503 e `vector_cleanup_pending` se o SQL foi confirmado e a limpeza vetorial falhou. Reenvie apenas o mesmo identificador com `retryVectors: true` após verificar se a negativa permanece vigente. Esse caminho não repete a exclusão SQL. Se houver novo aceite, divergência ou falha de consulta, interrompa a repetição e reconcilie. O serviço vetorial não participa da transação SQL. Mantenha os escritores suspensos durante a reconciliação. A ação administrativa legada de purge por telefone cobre apenas revogação e mensagens de transporte.
