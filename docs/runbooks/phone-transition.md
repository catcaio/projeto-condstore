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

O teste `rollback.test.ts` amplia a projeção de mensagens em memória com `from_phone_hash`. Verifica duas passagens sem reescrita na segunda, restauração de valores distintos e aborto de todo o lote se um dos dois hashes mudar antes da reversão. Exercita separadamente aceite posterior e nova negativa. O teste modela o conflito em uma cópia e não implementa um migrador. O script de simulação não escreve nem certifica a integridade do segundo hash.

## Retenção por finalidade e limites de autorização

A [política pública, §§ 2 e 4–5](<../../src/app/(public)/privacidade/page.tsx>) vincula a guarda operacional à necessidade do serviço e prevê solicitação de exclusão. Os 30 minutos de inatividade referem-se à sessão. A [política de dados brutos](../data-retention.md) delimita tabelas específicas. Nenhuma dessas fontes fixa prazo para a transcrição, o vínculo do contato ou a prova de consentimento. A decisão sobre finalidade, prazo, evento inicial, acesso e descarte desses registros permanece pendente. Este ensaio não atribui uma base legal nem autoriza guarda indefinida.

As rotas administrativas exigem sessão com papel de administrador e tenant correspondente. A permissão técnica de chamar a rota não decide o destino dos dados. Confira apenas identidades verificadas, em um tenant por vez. Interrompa a operação diante de ambiguidade, consulta incompleta ou vínculo incompatível. Um telefone compartilhado não autoriza inferir a organização nem excluir dados de todos os contatos.

### Matriz de verificação por telefone

Referência anterior em `bf9d0dc`. O DELETE de telefone já revogava, removia registros de transporte e funil e solicitava limpeza vetorial por uma chave. O texto de sucesso anterior excedia esse alcance. A matriz descreve o escopo parcial de `DELETE purge-user` e o que verificar com fixtures na exportação `POST export-user`. Inspecione o [esquema](../../src/drizzle/schema.ts) e os [handlers](../../src/app/api/tenants/%5BtenantId%5D/privacy) ao revalidar.

| Registro e finalidade | Resultado do pedido parcial | Conteúdo preservado e efeito |
|---|---|---|
| `messages`, transporte | Remove linhas das chaves verificadas. A exportação prévia projeta campos da mensagem, inclusive o campo de corpo armazenado. | A remoção não alcança a transcrição em outra tabela. O histórico de transporte fica indisponível. |
| `freight_funnel_events`, etapas comerciais | Remove eventos vinculados. A exportação prévia inclui etapa e origem. | Métricas já consolidadas em `metrics_daily` ficam fora dessa operação. Pode haver diferença entre totais históricos e recontagem dos eventos. |
| `conversations`, `conversation_messages`, `conversation_assignments`, atendimento | Preserva cabeçalho, telefone cifrado, chave, vínculos, atribuições, texto, metadados e referências do provedor. A exportação inclui uma projeção das mensagens vinculadas. | Operadores autorizados ainda podem consultar a conversa no Cockpit. O texto livre pode identificar pessoas e não é um log mínimo de auditoria. |
| `customer_contacts`, `customers`, CRM | Preserva nome, canais disponíveis, chaves e vínculo com cliente e organização. | O CRM pode reconhecer novo atendimento. Retirar o vínculo exige tratar reentrada, duplicações e números compartilhados. |
| `end_user_consents` e `user_consents_log`, decisão e evidência | Mantém negativa e histórico. A exportação inclui decisão efetiva e histórico. | Permanecem chaves, decisões, datas, origem, contadores e eventual hash de IP. Excluir a negativa sem proteção equivalente pode reabilitar um acesso indevido. |
| `frank_events`, pontos vetoriais e `queue_jobs`, recuperação e repetição | Solicita limpeza apenas dos pontos do lote de eventos identificado no tenant. A fila guarda IDs enquanto a limpeza está pendente e limpa esses IDs ao concluir. | Eventos SQL, conteúdo associado e registro da operação permanecem fora da remoção de pontos. A confirmação SQL isolada não comprova limpeza vetorial. |
| Deduplicação, eventos operacionais, registros de auditoria e cópias externas | A rota não certifica eliminação desses registros, de backups ou de cópias do provedor. | A deduplicação evita reprocessamento. A existência e o ciclo de vida de cópias externas exigem conferência própria. |
| Organizações, contas, sites, pedidos, documentos fiscais, comprovantes e linhas do tempo | Fora do escopo telefônico. Não usar a operação de organização como extensão da exclusão pessoal. | Preserva o funcionamento de pedidos, faturamento e logística e evita afetar terceiros. |

`POST revoke` altera a decisão sem apagar conteúdo. O `POST purge` legado por telefone limita-se a revogar e remover mensagens de transporte. Ele preserva também funil e vetores. O `POST export` legado fornece um resumo da decisão. Nenhuma dessas respostas certifica portabilidade ou eliminação integral.

### Prazos existentes e operações suspensas

- A política de dados brutos indica 180 dias para eventos públicos, funil e logs de simulação de frete, 365 para cliques de atribuição e 30 para deduplicação de entrada. O [configurador](../../src/infra/config/data-retention.ts) prevê ainda tratamento de dados pessoais de mensagens e funil em 30 e 90 dias por padrão. O [cron](../../src/modules/jobs/cleanupRetention.ts) adota um padrão geral diferente de 90 dias quando faltam configurações específicas. Confira a configuração efetiva antes de qualquer decisão.
- A [limpeza de métricas](../../src/modules/metrics/retention-cleanup.service.ts) trata lotes globais e ainda referencia a coluna legada de origem da mensagem. Mantenha suspensos o job interno e o cron correspondente nesta transição. Nenhuma dessas configurações comprova que houve limpeza. Manter chaves relacionáveis após retirar o texto não garante anonimização.
- O [simulador de retenção](../../scripts/lgpd-purge-retention.ts) por tenant conta mensagens estritamente anteriores ao corte configurado, com padrão técnico de 30 dias, referência v1 coincidente, contato único e negativa com histórico. Só conte em ambiente descartável. Não extrapole esse valor para transcrições ou outros registros. O job da Central do Comprador por `purge_at` tem finalidade separada.

### Decisão pendente e bloqueio de exclusão completa

1. Se a continuidade do atendimento justificar conservar conteúdo, delimitar por finalidade os campos, perfis autorizados, prazo e revisão. A conversa continuará acessível e o pedido de eliminação integral ficará pendente.
2. Se bastar manter indicadores e evidência de decisão, avaliar eliminar texto, metadados livres e cópias vinculáveis, conservando agregados e uma prova restrita com tenant, identificador necessário ao bloqueio, decisão, data e origem. Justificar separadamente campos extras. A prova ainda será vinculável. O Cockpit perderá a leitura integral da conversa.
3. Se for necessário desfazer o vínculo pessoal, avaliar a remoção das referências verificadas e a anonimização irreversível do conteúdo remanescente, inclusive derivados. Antes disso, definir como respeitar negativas e tratar novo contato sem reassociação indevida. Validar perda de histórico, exportação e reentrada sem alterar registros de terceiros ou fiscais.

Até a decisão, rejeite pedidos de eliminação completa ou de escopo adicional antes de qualquer escrita. Teste que o retorno não indica sucesso, que não há alteração SQL nem chamada vetorial e que o pedido não é convertido silenciosamente em limpeza parcial. Na limpeza parcial informe explicitamente o que permaneceu. Preserve o pedido de exclusão integral para análise humana.

### Repetição da limpeza vetorial em teste

Cada `DELETE purge-user` por telefone exige o cabeçalho `Idempotency-Key` com UUID v4 gerado pelo cliente. Se o SQL foi confirmado e a limpeza vetorial ficou pendente, confira `queue_jobs` no estado `awaiting_vectors`. Reenvie o mesmo UUID e o mesmo `phoneHash` original com `retryVectors: true`. A repetição deve alcançar somente os IDs já capturados, mesmo após novo aceite, sem revogar outra vez ou excluir mensagens recentes. Sem lote correspondente espere HTTP 409 e interrompa. Não gere outro UUID para contornar a divergência. Verifique a remoção dos IDs da fila ao concluir e a preservação dos eventos posteriores.

### Reaceite no WhatsApp

Após negativa auditada e com vínculo único verificável, envie “Aceito” no canal autenticado. A primeira mensagem só solicita a confirmação. Responda com o comando recebido em até cinco minutos. Há três tentativas por desafio. Uma nova revogação invalida o comando. Em caso de expiração, solicite outro. A decisão só vale com registro posterior à negativa na precisão do banco. Sem vínculo ou evidência suficiente, mantenha o bloqueio. O registro técnico em `queue_jobs` fica fora do processamento de tarefas, contém apenas prova derivada e metadados, é consumido na confirmação e substituído na próxima emissão após expirar. A expiração lógica não remove registros abandonados.

### Reindexação suspensa

A reindexação de chat está suspensa, inclusive no modo padrão ou misto. Selecione exclusivamente documentos quando aplicável. Antes da transição, interrompa agendamentos e drene processos e requisições anteriores. Uma versão antiga em execução pode continuar gravando. Mesmo no rollback mantenha a suspensão em todas as entradas.

A limpeza vetorial continua parcial. Lotes concluídos já descartaram seus IDs e a presença do evento em SQL não prova elegibilidade. Para reabrir, reconcilie o histórico, defina a guarda dos marcadores de exclusão por evento e tenant e valide a ordenação entre gravações e exclusões no destino, inclusive após perda de confirmação. Uma consulta antes do envio não protege contra uma gravação em trânsito. A decisão sobre retenção de transcrição, CRM e eventos SQL segue pendente.
