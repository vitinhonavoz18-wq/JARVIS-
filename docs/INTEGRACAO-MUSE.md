# Integração Jarvis ↔ Muse

O Muse (agente pessoal do Franklin) consulta e alimenta o Jarvis por uma API própria, e o Jarvis avisa o Muse por webhook assinado. É um app de **usuário único**: só a conta do Franklin é aceita, validado no servidor.

Contrato completo: [`muse-openapi.json`](./muse-openapi.json) (também servido sem chave em `GET /functions/v1/muse-api/openapi.json`; o contrato não contém nenhum dado).

## 1. Passo único do Franklin

1. No Jarvis: **Configurações → Muse → Gerar chave** (nome, validade, “ler e escrever” ou “somente ler”).
2. A chave (`jmu_…`) aparece **uma única vez**. Cole-a direto no **cofre seguro do Muse**. Não a envie em chat, arquivo ou print.
3. No Muse, configure a base `https://<projeto>.supabase.co/functions/v1/muse-api` e use `Authorization: Bearer <chave>`.

Para revogar: **Configurações → Muse → Revogar** (vale na hora). O servidor guarda só o hash (SHA-256) da chave; ela nunca é devolvida por nenhuma resposta.

## 2. Configuração do servidor (automática no deploy)

O workflow **Publicar JARVIS** aplica migrations, publica as funções e cria o que faltar, sem sobrescrever o que já existe. Ele depende de **um** segredo no GitHub (ambiente `production`): `SUPABASE_ACCESS_TOKEN`, token pessoal do Supabase que começa com `sbp_`.

| Item | Onde fica | Quem cria |
|---|---|---|
| Conta autorizada | Vault: `muse_owner_id` → `owner_lock.owner_id` (a variável `MUSE_ALLOWED_USER_ID`, se existir, tem prioridade). Sem nenhum dos dois: `503 not_configured`. | quem opera o projeto |
| Cron por minuto (lembretes, automações, avisos ao Muse) | Vault: `project_url` e `cron_secret`; agendado pela migration `20261222000006` | quem opera o projeto |
| `INTEGRATIONS_ENCRYPTION_KEY` | secret da função (cifra AES-256-GCM) | deploy, se faltar |
| `ALLOWED_ORIGIN` | secret da função: domínio do app + origens do app Android/iOS. Sem ela o CORS fica aberto (`*`). | deploy, se faltar |
| `MUSE_RATE_READ_PER_MIN` / `MUSE_RATE_WRITE_PER_MIN` | secret opcional (padrão 120 / 30) | opcional |

O repositório é público: nunca grave aqui identificadores de conta, tokens ou segredos.

**Fechar o cadastro público.** A migration instala um gatilho em `auth.users`. Se já existir usuário (produção), ele **trava novos cadastros automaticamente**; em banco vazio fica aberto (para o primeiro acesso e para o CI). Para travar/destravar: `select public.set_signups_locked(true);` (somente `service_role`). Recomendação adicional: desligue “Allow new users to sign up” em Authentication → Providers → Email. A aba “Criar conta” foi removida do login.

## 3. Autenticação, escopos e erros

- `jarvis:read` → todas as leituras. `jarvis:write` → todas as escritas. Expiração obrigatória (1–365 dias), no máximo 5 chaves ativas.
- Chave na URL é recusada (`key_in_url_rejected`). Erros têm sempre o formato `{ ok:false, request_id, error:{ code, message, retryable, outcome_unknown?, details? } }`.
- **Erro de consulta nunca vira lista vazia**: falha do banco devolve 5xx sem o campo `data`.
- Limite por chave: `429 rate_limited` com `Retry-After`. Se o contador falhar, a chamada é recusada.

## 4. Escritas

- `Idempotency-Key` (8–128 caracteres) é **obrigatória**. Mesma chave + mesmo conteúdo = mesma resposta (`Idempotent-Replayed: true`), sem duplicar; mesma chave + conteúdo diferente = `422 idempotency_key_reused`.
- `?dry_run=true` (ou `"dry_run": true` no corpo) mostra o que seria feito, sem gravar nada e sem exigir `Idempotency-Key`.
- **Timeout / resultado desconhecido**: resposta `503 outcome_unknown` (`error.outcome_unknown = true`). O Muse **não deve dizer “não foi feito”**: deve repetir a **mesma** chamada com a **mesma** `Idempotency-Key`. Os ids são determinísticos, então o retry não duplica.
- **Exclusão e alteração em massa** exigem confirmação registrada no servidor: a 1ª chamada devolve `409 confirmation_required` com `error.details.confirmation.id`. O Franklin aprova no app (Configurações → Muse → “O Muse pediu sua aprovação”) — ou, se ele ativar o modo “repasse”, o Muse chama `POST /v1/confirmations/{id}/relay-approve` com a frase dele. Depois repete a chamada com `X-Confirmation-Id`. A confirmação vale 10 minutos, é de **uso único** e presa à ação e ao conteúdo exatos.
- Toda escrita é auditada com origem `muse` (Configurações → Muse → “O que o Muse fez”) e, quando possível, é reversível (`Desfazer` no app, ou `POST /v1/audit/{id}/undo` com confirmação).

## 5. Chaves de API salvas

O Muse **nunca** recebe o valor de uma chave. `GET /v1/integrations/keys` devolve só metadados (serviço, finalidade, escopos, validade, último uso, ativa). Para usar um serviço, o Muse pede a **ação** (`POST /v1/integrations/projects/{id}/actions/{capability}` ou `.../automations/{id}/runs`): o servidor do Jarvis usa a credencial por dentro e devolve apenas o resultado. Ações não-leitura exigem `jarvis:write`; as destrutivas exigem confirmação. Os segredos ficam cifrados (AES-256-GCM, AAD por dono) e nunca entram em resposta, snapshot ou exportação.

## 6. Jarvis → Muse (webhook)

Configure em Configurações → Muse o endereço **https** do Muse e ative. Eventos: `job.requested`, `job.updated`, `task.due`, `debt.due`, `alert.critical` (e `test.ping`). Limites: 20 por varredura e 100 por dia; só para o endereço do Franklin.

Cabeçalhos: `X-Jarvis-Event`, `X-Jarvis-Event-Id`, `X-Jarvis-Correlation-Id`, `X-Jarvis-Timestamp` (segundos), `X-Jarvis-Signature` = `sha256=` + HMAC-SHA256(segredo, `"{timestamp}.{corpo}"`).

**Segredo do webhook** = `hex(HMAC-SHA256(chave_do_muse, "jarvis-muse-webhook-v1"))` — o Muse recalcula a partir da chave que já guarda; nada a colar além da chave.

```js
// Verificação no Muse (Node/Deno)
const secret = hmacHex(museKey, 'jarvis-muse-webhook-v1');
const ts = req.headers['x-jarvis-timestamp'];
if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) throw new Error('replay');      // anti-replay
const expected = 'sha256=' + hmacHex(secret, `${ts}.${rawBody}`);
if (!timingSafeEqual(expected, req.headers['x-jarvis-signature'])) throw new Error('assinatura');
if (seen(event.correlation_id)) return ok();                                          // dedupe
```

Entrega: responda 2xx. Em 5xx/408/429/rede há retry com backoff (1, 2, 4, 8, 15 min; até 6 tentativas); 4xx é recusa definitiva. Ao esgotar, o evento vira “dead” e o Jarvis cria um alerta. O mesmo `correlation_id` nunca é enfileirado duas vezes.

### Tarefas delegadas (o Jarvis pede, o Muse executa)

O Franklin delega em Configurações → Muse ou dizendo “peça ao Muse para …” (com confirmação). O pedido vai para a mesma fila assinada, nos eventos `job.requested` (com `job_id`, `attempt`, `title`, `instructions`, `deadline_at`) e `job.updated` (aprovação, cancelamento ou prazo encerrado). Sem webhook, o Muse consulta `GET /v1/jobs`.

1. Ao começar: `POST /v1/jobs/{id}/status` com `{ "attempt": 1, "status": "running", "progress": 10 }`.
2. Antes de um passo crítico (gasto, envio, exclusão): `waiting_approval` com a pergunta em `message`. O Muse só continua quando a tarefa voltar para `running`; ele não consegue se aprovar.
3. Ao terminar: `succeeded` com `result`, ou `failed` com `message`.

O `attempt` deve ser o recebido: resposta de tentativa antiga é recusada (`stale_attempt`). Prazo encerrado vira `expired`, e o que foi feito é tratado como desconhecido. O dono pode reenviar até 5 tentativas.

**Sem laços:** o Muse não tem rota para criar tarefas, não recebe eco do que ele mesmo informou, os avisos gerados por ele nunca são “críticos” e o banco limita a 20 tarefas ativas e 50 por dia. O resultado é exibido como texto; o Jarvis não o executa.

## 7. Segurança adicional entregue

- Tetos rígidos de custo de IA/voz (não podem ser elevados por configuração): 1000 requisições e 3 M tokens por dia, US$ 50 por mês, 30 000 caracteres de TTS/dia, 100 transcrições e 200 MB/dia. Contagem atômica no banco.
- SSRF: webhook, n8n e conectores só aceitam HTTPS público (porta 443), sem credenciais na URL, bloqueando IPs internos/metadados e hosts que resolvem para rede interna; redirecionamentos não são seguidos.
- CSP no deploy (`scripts/build-worker.mjs`): scripts só do próprio domínio, conexões só ao próprio domínio e ao Supabase.

- `GET /health` devolve `ready: true` só quando a criptografia (com autoteste de cifrar/decifrar) e a conta autorizada estão prontas, sem dizer o que falta.

### Troca da `INTEGRATIONS_ENCRYPTION_KEY`

Gere no próprio aparelho e cadastre em Supabase → Edge Functions → Secrets; nunca em chat ou arquivo. Com a tabela `integration_secrets` **vazia**, a troca é livre. Com segredos gravados, trocar a chave os torna ilegíveis: antes, revogue as chaves do Muse e tenha em mãos as credenciais do n8n e dos projetos para cadastrá-las de novo depois.

## 8. Limitações conhecidas (honestas)

- Rebinding de DNS: há uma janela mínima entre a checagem de DNS e a conexão (o runtime não permite fixar o IP).
- Desfazer não recria lembretes cancelados nem desfaz conclusão de tarefa recorrente.
- O comportamento do gatilho de cadastro com o GoTrue real não foi exercitado em ambiente Supabase completo; foi testado em Postgres.
- Dívidas não existiam no Jarvis: foram criadas as tabelas `debts` e `debt_payments`.
