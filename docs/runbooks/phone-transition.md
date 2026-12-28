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
5. Confira na exportação o histórico de consentimento e as mensagens da conversa vinculada ao mesmo tenant. No expurgo parcial sem escopo de minimização, distinga mensagens de transporte (`messages`) e eventos do funil de `conversationMessages` e logs de consentimento. Estes últimos permanecem preservados, com prazo a definir. Não anuncie exclusão integral. Uma falha vetorial após commit SQL exige reconciliação separada.

## Reversão

Interrompa os escritores em caso de divergência. Antes da primeira escrita v1, é possível reverter o código. Após essa escrita, mantenha leitores de ambas as versões e as chaves correspondentes. Não misture versões de escritores.

No ensaio descartável, registre em memória tenant, tabela, identificador e valores anterior e novo de cada referência, inclusive `from_phone_hash` de mensagens. Em transação, confira o vínculo atual e restaure somente referências que ainda correspondam ao valor esperado. Se qualquer referência divergir, reverta a transação inteira e investigue. Preserve decisões, logs e revogações posteriores. Não restaure linhas excluídas.

Compare os vínculos com o estado inicial, confirme que o segundo tenant não mudou e repita a simulação. Uma negativa adicional em v1 deve continuar presente mesmo após restaurar os vínculos. Mantenha a operação suspensa até reconciliar totais, testar leitores e escritores em conjunto e obter aprovação humana.

## Conferência de concorrência

Use o MySQL efêmero criado pelo workflow de cobertura. O mesmo servidor em loopback precisa conter o banco descartável `cas_test` e o banco separado `privacy_test`, com o esquema Drizzle atual. Com `TEST_DATABASE_URL` apontando exclusivamente a esse `cas_test`, rode `npx vitest run phone-mysql.test.ts`. As fixtures usam tenants aleatórios. O servidor deve ser descartado após o ensaio.

O teste `rollback.test.ts` amplia a projeção de mensagens em memória com `from_phone_hash`. Verifica duas passagens sem reescrita na segunda, restauração de valores distintos e aborto de todo o lote se um dos dois hashes mudar antes da reversão. Exercita separadamente aceite posterior e nova negativa. O teste modela o conflito em uma cópia e não implementa um migrador. O script de simulação não escreve nem certifica a integridade do segundo hash.

## Retenção por finalidade e limites de autorização

A [política pública, §§ 2 e 4–5](<../../src/app/(public)/privacidade/page.tsx>) vincula a guarda operacional à necessidade do serviço e prevê solicitação de exclusão. Os 30 minutos de inatividade referem-se à sessão. A [política de dados brutos](../data-retention.md) delimita tabelas específicas. Nenhuma dessas fontes fixa prazo para a transcrição, o vínculo do contato ou a prova de consentimento. A minimização por pedido verificado é a direção aprovada. Prazos e exceções exigem avaliação por finalidade. Este ensaio não atribui uma base legal nem autoriza guarda indefinida.

As rotas administrativas exigem sessão com papel de administrador e tenant correspondente. A permissão técnica de chamar a rota não decide o destino dos dados. Confira apenas identidades verificadas, em um tenant por vez. Interrompa a operação diante de ambiguidade, consulta incompleta ou vínculo incompatível. Um telefone compartilhado não autoriza inferir a organização nem excluir dados de todos os contatos.

### Operação parcial legada sem escopo de minimização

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

### Minimização de pedido verificado

A decisão de produto de 28/12 determina a remoção de conteúdo pessoal identificável do titular. A operação de transporte permanece separada. O endpoint de titular recusa a exclusão de organização inteira. Não use o modo parcial para dar baixa no pedido de minimização.

1. Um administrador do tenant verifica o pedido, a identidade do titular e o vínculo exclusivo, registra a autorização no processo restrito de atendimento e confere o contato e a chave v1. A confirmação administrativa é uma declaração humana. O sistema não valida documentos nem deduz titularidade da posse do telefone. Sem evidência, com telefone compartilhado ou divergência, encaminhe para análise individual.
2. No ensaio, use **Minimizar dados vinculados** ou o DELETE com `scope=minimize`, `subjectVerified=true`, `contactId`, `phoneHash` canônico e uma chave de operação UUID v4. Registre a chave no processo restrito antes de tentar uma recuperação. Não inclua documentos ou dados brutos no pedido técnico. A mesma chave fica vinculada ao tenant, contato, escopo e hash. O cliente mantém a chave apenas na página atual.
3. A transação serializável bloqueia o tenant e revalida a origem, o contato, a conta, a organização e os vínculos. Em 409 interrompa para revisão. Em caso de resposta perdida consulte a operação repetindo o mesmo pedido com a mesma chave. Para recuperar apenas vetores use também `retryVectors=true`. Um 503 com `sqlCommitted=true` deixa a etapa externa pendente. Nenhum retry deve selecionar eventos novos.
4. O administrador verifica as evidências abaixo. Enquanto houver fonte a reconciliar, marque o processo como parcial. Um 200 confirma somente o conjunto vinculado e a confirmação dos IDs enviados ao destino configurado. `completeErasure` permanece falso.

| Fonte e vínculo | Tratamento e limite | Acesso e verificação |
|---|---|---|
| Transporte, funil e atendimento por telefone e conversa | Remove corpo, anexos de metadados SQL, espelho, etapas, cabeçalho, mensagens e atribuições. Não alcança arquivos externos. | Administrador verifica contagens e reaplica exportação. Sem contato verificável a consulta deve retornar 409. |
| CRM do contato e da conversa | Remove contato inteiro, notas da conversa e texto da tarefa vinculada. Limpa o nome copiado para organização provisória exclusiva quando ainda coincide. Preserva cliente estrutural, outras pessoas e razão social cadastrada. | Responsável CRM revisa campos livres sem vínculo inequívoco, notas gerais, oportunidades, tarefas, retornos e linhas do tempo. Tratar somente o conteúdo pessoal comprovado. |
| Pedidos, cotações, simulações, comprovantes e faturas | Desvincula a conversa de pedidos e simulações. Não apaga transações ou documentos. | Responsáveis comercial e fiscal verificam necessidade, acesso restrito e descarte do excedente por finalidade. |
| Consentimento e desafios | Preserva negativa canônica por tenant e evidência de decisão com ID, data e chave pseudônima. Retira IP, fonte livre do histórico, aliases e contador. Descarta o desafio, mesmo expirado. | Administração de privacidade verifica a negativa. Sem contato, “Aceito” não cria prova de identidade. Após nova verificação humana e novo vínculo, exigir novo desafio. A exportação posterior não deve recuperar a transcrição antiga. |
| Frank SQL e vetores | Usa aliases, ID de estado e de conversa. Captura IDs antes de remover eventos, estado, memória, entrada enfileirada, sugestões e treino ligados. Vetores seguem em etapa separada. | Operação restrita confere lote e confirmação. Revisar sessões órfãs, conhecimento copiado e destinos históricos. |
| Operacional e auditoria | Remove dados livres e referências em eventos operacionais vinculados e dados de eventos de ecossistema e auditoria ligados à conversa. Conserva contagens e estrutura de auditoria. | Segurança revisa logs históricos, erros, ações, execuções e JSON sem vínculo estruturado. Não pesquisar por aproximação para apagar em massa. |
| Filas, deduplicação e webhooks | Preserva IDs de repetição, hash de payload e marcadores derivados de sessão para impedir reprocessamento. A fila de vetores esvazia os IDs após confirmação. | Operação verifica fila, consumidores, caches e mensagens em trânsito. Não remover marcadores ao reverter código. Desafios abandonados fora do escopo expiram logicamente. |
| Exportações, anexos, logs externos, provedores e backups | Downloads anteriores, mídia, Twilio, serviços de IA, telemetria e backups estão fora da transação. | Controlador identifica destinatários, solicita tratamento e registra evidências e exceções. Em restauração isolar a cópia e reaplicar negativas e minimizações antes de liberar leitura ou indexação. |

Os papéis da matriz indicam responsáveis pela conferência. Não criam novas permissões no produto. Restringir o processo e os artefatos de auditoria aos responsáveis autorizados. Não fixar prazo com base na configuração de outro conjunto de dados.

### Critérios para implantação e reversão

Antes de eventual implantação autorizada, drenar ingressos e consumidores antigos, suspender cron, backfill e reindexação de chat, conferir chaves e destino e ensaiar com dois tenants descartáveis. Validar a barreira de escrita, duas chamadas simultâneas, falha antes do commit, reexecução após falha externa, exportação e reaceite em `consent-renewal-mysql.test.ts`. Conferir a política de retenção e executar também `phone-mysql.test.ts` e `rollback.test.ts`. Não liberar versões mistas.

Antes do commit, falha implica rollback SQL integral. Depois do commit não há reversão de conteúdo por rollback de código. Suspenda escritas, mantenha leitores compatíveis, negativas, marcadores e lotes, reconcilie pendências e só então retome com versão que respeite esses controles. Não reative endpoints antigos de exclusão de organização. A reindexação suspensa é uma perda funcional para reconstrução e atualização de busca de chat. Documentos continuam disponíveis por seleção exclusiva.

### Repetição da limpeza vetorial em teste

Cada `DELETE purge-user` por telefone exige o cabeçalho `Idempotency-Key` com UUID v4 gerado pelo cliente. Se o SQL foi confirmado e a limpeza vetorial ficou pendente, confira `queue_jobs` no estado `awaiting_vectors`. Reenvie o mesmo UUID e o mesmo `phoneHash` original com `retryVectors: true`. A repetição deve alcançar somente os IDs já capturados, mesmo após novo aceite, sem revogar outra vez ou excluir mensagens recentes. Sem lote correspondente espere HTTP 409 e interrompa. Não gere outro UUID para contornar a divergência. Verifique a remoção dos IDs da fila ao concluir e a preservação dos eventos posteriores.

### Reaceite no WhatsApp

Após negativa auditada e com vínculo único verificável, envie “Aceito” no canal autenticado. A primeira mensagem só solicita a confirmação. Responda com o comando recebido em até cinco minutos. Há três tentativas por desafio. Uma nova revogação invalida o comando. Em caso de expiração, solicite outro. A decisão só vale com registro posterior à negativa na precisão do banco. Sem vínculo ou evidência suficiente, mantenha o bloqueio. O registro técnico em `queue_jobs` fica fora do processamento de tarefas, contém apenas prova derivada e metadados, é consumido na confirmação e substituído na próxima emissão após expirar. A expiração lógica não remove registros abandonados.

### Reindexação suspensa

A reindexação de chat está suspensa, inclusive no modo padrão ou misto. Selecione exclusivamente documentos quando aplicável. Antes da transição, interrompa agendamentos e drene processos e requisições anteriores. Uma versão antiga em execução pode continuar gravando. Mesmo no rollback mantenha a suspensão em todas as entradas.

A limpeza vetorial continua parcial. Lotes concluídos já descartaram seus IDs e a presença do evento em SQL não prova elegibilidade. Para reabrir, reconcilie o histórico, defina a guarda dos marcadores de exclusão por evento e tenant e valide a ordenação entre gravações e exclusões no destino, inclusive após perda de confirmação. Uma consulta antes do envio não protege contra uma gravação em trânsito. Os marcadores por sessão protegem as escritas SQL cobertas. Não fornecem elegibilidade histórica por evento nem ordenação no destino externo.

### Trabalho anterior ao novo aceite

O ingresso do WhatsApp captura o tenant, a chave canônica e uma impressão dos IDs de negativas, incluindo aliases. Uma nova negativa altera essa impressão mesmo no mesmo segundo. O novo aceite não restaura a impressão anterior. Na mesma cadeia assíncrona, a gravação compara a origem com o histórico dentro da transação. Em fila canônica o produtor grava a impressão no envelope interno e o consumidor recupera a origem. Não preencher a origem de trabalhos antigos com o estado atual. Após negativa, escritas canônicas sem origem suficiente ficam bloqueadas. Não ativar o worker autônomo para ensaiar o fluxo.

Antes de habilitar escritores, drenar também promessas pendentes e filas de versões anteriores. Manter os IDs mínimos de negativa e os marcadores de aposentadoria. A garantia começa na captura da origem no ingresso, não cobre uma entrega externa ainda desconhecida ou uma chamada externa já em trânsito. Se o histórico estiver incompleto, interromper o processo e reconciliar antes de aceitar trabalho novo.

### Busca e cópias derivadas

| Origem | Tratamento da projeção local |
|---|---|
| Contato, conversa, mensagem e nota vinculada | Remove resultados de busca e notificações pelo tenant, tipo e ID. O marcador impede a reinserção tardia. IDs iguais em tipos diferentes permanecem independentes. |
| Cliente único e organização exclusiva | Mantém somente referência mínima se já indexada. Se houver outros vínculos, encaminhar para revisão individual. |
| Pedido e simulação vinculados ao cliente e à conversa, remessa vinculada ao pedido | Mantém somente referências mínimas já indexadas e remove notificações. Os documentos comerciais permanecem. |
| Memória e eventos Frank, sessão, sugestões, espelho de transporte, funil e eventos operacionais | Validar gravações antigas, sem origem e novas após revogação e reaceite. As referências opacas antigas continuam aposentadas. |
| Agregados de frete por faixa e região, métricas, eventos sem referência tipada, tarefas livres e caches | Não inferir titular por semelhança de texto, CEP ou nome. Revisar identificadores residuais e cópias sem vínculo. A tarefa genérica de sincronização de busca é um esqueleto e não reconstrói o índice. |

A referência mínima exibe o tipo e o UUID do registro. O identificador permanece pseudônimo e requer controle de acesso. O corpo, o telefone, o e-mail e os metadados ficam nulos. A consulta confirma a presença da fonte no tenant antes da paginação e oculta pedidos e remessas com exclusão lógica, inclusive remessas cujo pedido foi excluído. Pesquise por UUID ou por “Cliente”, “Pedido”, “Cotação” ou “Remessa”. Buscas pelo conteúdo descartado deixam de localizar essas referências. O marcador continua bloqueando a reposição de campos por gravações tardias, mesmo depois de novo aceite.

Não gerar entrada para registro sem índice prévio, identificador legado sem formato UUID ou cópia já removida em outra versão. Não reconstruir o índice com exportações antigas. No ensaio, conferir também uma transação nunca indexada, isolamento por tenant, repetição após novo aceite e exclusão lógica posterior.

Em MySQL descartável, use os testes de barreira e de busca em `consent-renewal-mysql.test.ts`. Confira a consulta GET antes e depois, gravações atrasadas, outro tenant, colisão entre tipos e criação de IDs novos. Para operações concluídas em versões anteriores, reconciliar cópias preexistentes separadamente. Repetir a chave do lote não amplia retroativamente o escopo.

Os marcadores SQL não ordenam operações remotas. A reindexação vetorial de chat permanece indisponível, inclusive nas seleções mistas. Isso impede reconstruir e atualizar a busca vetorial de chat. Antes de considerar a retomada, demonstrar em ambiente isolado a elegibilidade por evento desde o histórico inicial e a rejeição de gravações anteriores à exclusão no próprio destino, inclusive após perda de confirmação. Não há garantia de eliminação em serviços externos.

### RAG documental e perda funcional pendente de aceite

A recuperação de histórico de chat também está suspensa em ambas as APIs de contexto e no prompt, mesmo com RAG ativo e limite de chat positivo. O Frank perde a memória semântica de atendimentos anteriores. A reindexação de chat continua suspensa. Rafael precisa decidir se aceita essa redução funcional. Para reativar, além das garantias de ordenação no destino, exigir fonte SQL vigente por evento, titular, tenant, geração e consentimento comprovados até o uso no prompt. Reaceite não torna elegível uma geração anterior. Testar exclusão concorrente até a chamada do modelo. Nunca usar texto vetorial como fallback.

Empacotar e revisar em cada release somente os documentos habilitados para contexto (README.md, docs/README.md e docs/brand-identity.md), sem dados de clientes ou conteúdo privado. Outros arquivos ficam fora da recuperação até revisão explícita. Usar os padrões de ingestão de 800 caracteres com sobreposição de 120. Mudanças de conteúdo ou sanitização podem deslocar trechos. O índice fornece referências, sem texto. O cache documental por tenant, coleção e digest da consulta guarda referências por até 60 segundos. Cada leitura usa o arquivo local sanitizado. Arquivo ausente ou link simbólico não fornece contexto. O diagnóstico do script documental mostra apenas pontuações.

Antes de liberar tráfego, drenar e encerrar todas as instâncias antigas para descartar caches e prompts em voo. Validar com rag-documents.test.ts e conferir disponibilidade dos documentos no pacote. No rollback, manter RAG desligado e bloquear leitores antigos até restaurar uma versão com essas proteções. A suspensão não elimina cópias externas nem retroage sobre prompts já enviados.

### Ingestão documental e reconciliação simulada

Executar a partir da raiz de um pacote imutável e revisado. O contrato compartilhado em `src/core/ai/retrieval/documents.mjs` fixa os três caminhos acima e a janela 800/120. `--paths` admite apenas nomes exatos separados por vírgula. Diretórios, aliases, links, arquivos não regulares, bytes inválidos e parâmetros incompatíveis interrompem a operação. Revisar manualmente o conteúdo antes de autorizar qualquer envio. A sanitização por padrões não identifica todo dado pessoal ou confidencial. O provedor de embeddings recebe trechos sanitizados e, se solicitada, a consulta sanitizada. O Qdrant recebe vetores e referências por tenant, sem texto no payload de novos pontos. Os vetores também são dados derivados. Falhas após um lote podem deixar atualização parcial.

O contrato não remove pontos antigos, trechos excedentes, payloads com texto, logs, snapshots ou cópias dos provedores. Para ensaiar a reconciliação, usar exclusivamente fixtures e destinos simulados. Comparar inventário por tenant, origem, caminho e índice com o manifesto esperado do pacote. Listar separadamente referências desconhecidas, pontos antigos e divergências de conteúdo. Simular reconstrução em coleção documental vazia, validar contagens, ausência de texto e isolamento antes de simular a troca. Em falha, desativar recuperação e conservar o inventário para revisão. Nenhuma remoção em massa, troca de coleção ou eliminação externa está autorizada por este procedimento. Manter chat suspenso. A decisão sobre perda funcional continua pendente.
