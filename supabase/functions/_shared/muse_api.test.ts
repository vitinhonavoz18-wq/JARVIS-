// Testes da API do Muse (Deno): autenticação, escopo, allowlist, idempotência, dry_run, confirmação, metadados sem valor.
// Rodar: deno test --config supabase/functions/deno.json --allow-env --allow-read --allow-net supabase/functions/_shared/muse_api.test.ts
import { ok as assert, deepStrictEqual as eq, match as assertMatch, notStrictEqual as ne } from 'node:assert/strict';

Deno.env.set('SUPABASE_URL', 'https://jarvis.test');
const { handle, ROUTES, openApi } = await import('./muse/api.ts');
const { FakeDb, sha256 } = await import('./muse/testdb.ts');
const { envFrom } = await import('./muse/auth.ts');
import type { ApiDeps } from './muse/api.ts';

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const rawKey = () => `jmu_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/[+/=]/g, 'x')}`;

interface Kit { db: InstanceType<typeof FakeDb>; keys: Record<string, string>; call: (method: string, path: string, o?: CallOpts) => Promise<{ status: number; json: any; headers: Headers }>; svcCalls: unknown[] }
interface CallOpts { body?: unknown; key?: string | null; headers?: Record<string, string>; idem?: string | null }

async function kit(env: Partial<ApiDeps['env']> = {}): Promise<Kit> {
  const db = new FakeDb();
  const keys: Record<string, string> = { rw: rawKey(), ro: rawKey(), wo: rawKey(), expired: rawKey(), revoked: rawKey(), other: rawKey() };
  const mk = async (k: string, user: string, scopes: string[], extra: Record<string, unknown> = {}) =>
    db.seed('api_tokens', [{ user_id: user, kind: 'muse', name: k, token_hash: await sha256(keys[k]), token_prefix: keys[k].slice(0, 8), scopes, expires_at: new Date(Date.now() + 86_400_000).toISOString(), revoked_at: null, ...extra }]);
  await mk('rw', OWNER, ['jarvis:read', 'jarvis:write']);
  await mk('ro', OWNER, ['jarvis:read']);
  await mk('wo', OWNER, ['jarvis:write']);
  await mk('expired', OWNER, ['jarvis:read'], { expires_at: new Date(Date.now() - 1000).toISOString() });
  await mk('revoked', OWNER, ['jarvis:read'], { revoked_at: new Date().toISOString() });
  await mk('other', OTHER, ['jarvis:read', 'jarvis:write']);
  db.seed('user_preferences', [{ user_id: OWNER, timezone: 'America/Bahia', display_name: 'Franklin' }]);
  const svcCalls: unknown[] = [];
  const deps: ApiDeps = {
    db: db as never, env: { allowedUserId: OWNER, rateReadPerMin: 1000, rateWritePerMin: 1000, ...env },
    svc: {
      projectAction: (_d, _u, pid, cap, input, confirmed) => { svcCalls.push({ pid, cap, input, confirmed }); return Promise.resolve({ ok: true, data: { total: 42 }, source: 'FlyDelivery', fetchedAt: new Date().toISOString() }); },
      runAutomation: (_d, _u, r) => { svcCalls.push(r); return Promise.resolve({ ok: true, run: { id: 'run-1', status: 'requested' }, message: 'ok' }); },
    },
  };
  const call: Kit['call'] = async (method, path, o = {}) => {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    const key = o.key === undefined ? keys.rw : o.key;
    if (key) headers.Authorization = `Bearer ${key}`;
    if (o.body !== undefined) headers['Content-Type'] = 'application/json';
    if (o.idem) headers['Idempotency-Key'] = o.idem;
    const res = await handle(new Request(`https://jarvis.test/functions/v1/muse-api${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) }), deps);
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, headers: res.headers };
  };
  return { db, keys, call, svcCalls };
}

/* --------------------------------- contrato --------------------------------- */
Deno.test('OpenAPI é público (sem chave), não traz dados e cobre todas as rotas', async () => {
  const k = await kit();
  k.db.seed('tasks', [{ user_id: OWNER, title: 'SEGREDO-DE-TAREFA' }]);
  const r = await k.call('GET', '/openapi.json', { key: null });
  eq(r.status, 200);
  eq(r.json.openapi, '3.1.0');
  assert(!JSON.stringify(r.json).includes('SEGREDO-DE-TAREFA'));
  for (const route of ROUTES) assert(r.json.paths[route.path]?.[route.method.toLowerCase()], `rota fora do contrato: ${route.method} ${route.path}`);
  assert(r.json.components.securitySchemes.bearerAuth);
  // toda escrita real documenta Idempotency-Key
  const post = r.json.paths['/v1/tasks'].post;
  assert(post.parameters.some((p: { name: string }) => p.name === 'Idempotency-Key'));
  assert(post.parameters.some((p: { name: string }) => p.name === 'dry_run'));
  eq(openApi('https://x').info.version, '1.0.0');
  eq((await k.call('GET', '/v1/tasks', { key: null })).status, 401); // dados exigem chave
  eq((await k.call('GET', '/health', { key: null })).status, 200);
});

/* --------------------------------- autenticação e escopo --------------------------------- */
Deno.test('autenticação: ausente, malformada, desconhecida, expirada, revogada e em URL', async () => {
  const k = await kit();
  eq((await k.call('GET', '/v1/tasks', { key: null })).json.error.code, 'invalid_key');
  eq((await k.call('GET', '/v1/tasks', { key: 'jmu_curta' })).status, 401);
  eq((await k.call('GET', '/v1/tasks', { key: rawKey() })).json.error.code, 'invalid_key');
  eq((await k.call('GET', '/v1/tasks', { key: k.keys.expired })).json.error.code, 'key_expired');
  eq((await k.call('GET', '/v1/tasks', { key: k.keys.revoked })).json.error.code, 'key_revoked');
  const inUrl = await k.call('GET', `/v1/tasks?api_key=${k.keys.rw}`, { key: null });
  eq(inUrl.json.error.code, 'key_in_url_rejected');
  // Chave de atalho (jfv_) não vale aqui.
  eq((await k.call('GET', '/v1/tasks', { key: `jfv_${'a'.repeat(43)}` })).status, 401);
});

Deno.test('revogação é imediata e o último uso é registrado', async () => {
  const k = await kit();
  eq((await k.call('GET', '/v1/me')).status, 200);
  const row = k.db.T('api_tokens').find((t) => t.name === 'rw')!;
  assert(row.last_used_at, 'último uso não registrado');
  row.revoked_at = new Date().toISOString();
  eq((await k.call('GET', '/v1/me')).json.error.code, 'key_revoked');
});

Deno.test('allowlist: chave válida de outra conta é recusada; sem configuração tudo é recusado', async () => {
  const k = await kit();
  const r = await k.call('GET', '/v1/tasks', { key: k.keys.other });
  eq(r.status, 403);
  eq(r.json.error.code, 'forbidden');
  const closed = await kit({ allowedUserId: undefined });
  const c = await closed.call('GET', '/v1/tasks');
  eq(c.status, 503);
  eq(c.json.error.code, 'not_configured');
  eq(envFrom(() => undefined).allowedUserId, undefined);
  // Sem a variável, vale o dono registrado no banco; falha ao consultá-lo nunca libera acesso.
  closed.db.ownerId = OWNER;
  eq((await closed.call('GET', '/v1/tasks')).status, 200);
  eq((await closed.call('GET', '/v1/tasks', { key: closed.keys.other })).status, 403);
  closed.db.rpcFail.muse_owner_id = { message: 'rede' };
  eq((await closed.call('GET', '/v1/tasks')).json.error.code, 'dependency_unavailable');
});

Deno.test('escopos: leitura não escreve e escrita não lê', async () => {
  const k = await kit();
  const w = await k.call('POST', '/v1/tasks', { key: k.keys.ro, body: { title: 'x' }, idem: 'idem-ro-0001' });
  eq(w.status, 403);
  eq(w.json.error.code, 'insufficient_scope');
  eq(w.json.error.details.required, 'jarvis:write');
  eq(k.db.T('tasks').length, 0);
  const r = await k.call('GET', '/v1/tasks', { key: k.keys.wo });
  eq(r.status, 403);
  eq(r.json.error.details.required, 'jarvis:read');
});

Deno.test('limite de uso por chave devolve 429 com Retry-After', async () => {
  const k = await kit({ rateReadPerMin: 2 });
  eq((await k.call('GET', '/v1/me')).status, 200);
  eq((await k.call('GET', '/v1/me')).status, 200);
  const r = await k.call('GET', '/v1/me');
  eq(r.status, 429);
  eq(r.json.error.code, 'rate_limited');
  assert(r.headers.get('retry-after'));
  // o limite é por chave
  eq((await k.call('GET', '/v1/me', { key: k.keys.ro })).status, 200);
});

Deno.test('se o contador de taxa falhar, recusa (nunca libera sem controle)', async () => {
  const k = await kit();
  k.db.rpcFail.muse_rate_hit = { message: 'rede' };
  eq((await k.call('GET', '/v1/me')).json.error.code, 'rate_limiter_unavailable');
});

/* --------------------------------- leituras --------------------------------- */
Deno.test('leitura: só os dados do dono, e erro de consulta NUNCA vira lista vazia', async () => {
  const k = await kit();
  k.db.seed('tasks', [
    { user_id: OWNER, title: 'Pagar fornecedor', status: 'todo', due_at: '2026-12-22T12:00:00Z', deleted_at: null },
    { user_id: OWNER, title: 'Apagada', status: 'todo', deleted_at: '2026-12-01T00:00:00Z' },
    { user_id: OTHER, title: 'De outra conta', status: 'todo', deleted_at: null },
  ]);
  const ok = await k.call('GET', '/v1/tasks');
  eq(ok.status, 200);
  eq(ok.json.data.map((t: { title: string }) => t.title), ['Pagar fornecedor']);
  eq(ok.json.truncated, false);
  k.db.failOnce('tasks', 'select', { code: '57014', message: 'timeout' });
  const bad = await k.call('GET', '/v1/tasks');
  assert(bad.status >= 500, `esperava erro, veio ${bad.status}`);
  eq(bad.json.ok, false);
  assert(!('data' in bad.json), 'erro não pode trazer data (lista vazia)');
  k.db.failOnce('tasks', 'select', { message: 'fetch failed' });
  const net = await k.call('GET', '/v1/tasks');
  eq(net.status, 503);
  eq(net.json.error.retryable, true);
});

Deno.test('leitura: parâmetros inválidos dão 400 honesto', async () => {
  const k = await kit();
  eq((await k.call('GET', '/v1/tasks?limit=999')).json.error.code, 'invalid_parameter');
  eq((await k.call('GET', '/v1/tasks?status=banana')).status, 400);
  eq((await k.call('GET', '/v1/expenses?month=2026-13')).status, 400);
  eq((await k.call('GET', '/v1/search')).status, 400);
  eq((await k.call('GET', '/v1/tasks/nao-e-uuid')).status, 404);
});

Deno.test('busca unificada devolve a origem de cada resultado', async () => {
  const k = await kit();
  k.db.seed('notes', [{ user_id: OWNER, title: 'Ideia FlyDelivery', content_text: 'cobrança por entrega', deleted_at: null }]);
  k.db.seed('tasks', [{ user_id: OWNER, title: 'Revisar entrega', status: 'todo', deleted_at: null }]);
  k.db.seed('debts', [{ user_id: OWNER, creditor: 'Transportadora entrega', original_amount: 100, status: 'open' }]);
  const r = await k.call('GET', '/v1/search?q=entrega');
  eq(r.status, 200);
  const types = r.json.data.map((h: { type: string }) => h.type).sort();
  eq(types, ['debt', 'note', 'task']);
  for (const h of r.json.data) assert(h.origin.table && h.origin.id && h.origin.link, 'sem origem');
});

Deno.test('resumo financeiro: números vêm dos registros, por moeda, sem inventar', async () => {
  const k = await kit();
  const empty = await k.call('GET', '/v1/finance/summary');
  eq(empty.json.data.debts.open_count, 0);
  eq(empty.json.data.debts.total_due, {});
  eq(empty.json.data.expenses.total_by_currency, {});
  const today = new Date().toISOString().slice(0, 10);
  const soon = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  k.db.seed('debts', [
    { id: 'd1', user_id: OWNER, creditor: 'Fornecedor A', original_amount: 1000.1, currency: 'BRL', due_date: soon, status: 'open' },
    { id: 'd2', user_id: OWNER, creditor: 'Fornecedor B', original_amount: 200.2, currency: 'BRL', due_date: '2020-01-01', status: 'open' },
    { id: 'd3', user_id: OWNER, creditor: 'Quitada', original_amount: 50, currency: 'BRL', due_date: soon, status: 'paid' },
  ]);
  k.db.seed('debt_payments', [{ user_id: OWNER, debt_id: 'd1', amount: 0.1 }]);
  k.db.seed('expenses', [
    { user_id: OWNER, amount: 10.1, currency: 'BRL', category: 'Hospedagem', spent_on: today },
    { user_id: OWNER, amount: 20.2, currency: 'BRL', category: 'Hospedagem', spent_on: today },
  ]);
  const s = await k.call('GET', '/v1/finance/summary');
  eq(s.json.data.debts.total_due, { BRL: 1200.2 });
  eq(s.json.data.debts.overdue.map((d: { creditor: string }) => d.creditor), ['Fornecedor B']);
  eq(s.json.data.debts.due_within_days.items.map((d: { creditor: string }) => d.creditor), ['Fornecedor A']);
  eq(s.json.data.expenses.total_by_currency, { BRL: 30.3 });
  k.db.failOnce('debts', 'select', { code: '57014', message: 'timeout' });
  const bad = await k.call('GET', '/v1/finance/summary');
  assert(bad.status >= 500 && !('data' in bad.json), 'falha financeira não pode virar zero');
});

/* --------------------------------- escrita: idempotência e dry_run --------------------------------- */
Deno.test('escrita exige Idempotency-Key; dry_run não exige e não altera nada', async () => {
  const k = await kit();
  const miss = await k.call('POST', '/v1/tasks', { body: { title: 'Ligar para o contador' } });
  eq(miss.status, 400);
  eq(miss.json.error.code, 'idempotency_key_required');
  eq(k.db.T('tasks').length, 0);
  const dry = await k.call('POST', '/v1/tasks?dry_run=true', { body: { title: 'Ligar para o contador', due_at: '2026-12-22T12:00:00-03:00' } });
  eq(dry.status, 200);
  eq(dry.json.dry_run, true);
  eq(dry.json.applied, false);
  eq(dry.json.preview.title, 'Ligar para o contador');
  eq(k.db.T('tasks').length, 0);
  eq(k.db.T('muse_audit').length, 0);
  eq(k.db.T('muse_idempotency').length, 0);
  const dry2 = await k.call('POST', '/v1/tasks', { body: { title: 'Ligar', dry_run: true } });
  eq(dry2.json.dry_run, true);
  eq(k.db.T('tasks').length, 0);
});

Deno.test('idempotência: repetir a mesma chamada não duplica e devolve a resposta original', async () => {
  const k = await kit();
  const body = { title: 'Enviar proposta', priority: 'high' };
  const a = await k.call('POST', '/v1/tasks', { body, idem: 'idem-0001-abc' });
  eq(a.status, 201);
  eq(a.json.applied, true);
  const b = await k.call('POST', '/v1/tasks', { body, idem: 'idem-0001-abc' });
  eq(b.status, 201);
  eq(b.json.replayed, true);
  eq(b.headers.get('idempotent-replayed'), 'true');
  eq(b.json.entity.id, a.json.entity.id);
  eq(k.db.T('tasks').length, 1);
  // mesma chave, outro conteúdo → recusado
  const c = await k.call('POST', '/v1/tasks', { body: { title: 'Outra coisa' }, idem: 'idem-0001-abc' });
  eq(c.status, 422);
  eq(c.json.error.code, 'idempotency_key_reused');
  eq(k.db.T('tasks').length, 1);
  // chave nova → nova tarefa
  eq((await k.call('POST', '/v1/tasks', { body, idem: 'idem-0002-abc' })).status, 201);
  eq(k.db.T('tasks').length, 2);
  // auditoria com origem muse
  const audit = await k.call('GET', '/v1/audit');
  assert(audit.json.data.length >= 2 && audit.json.data.every((x: { origin: string }) => x.origin === 'muse'));
});

Deno.test('timeout/rede: resultado DESCONHECIDO volta como desconhecido e o retry não duplica', async () => {
  const k = await kit();
  const body = { title: 'Reunião com cliente' };
  // A 1ª tentativa grava, mas a resposta se perde (erro sem código): o servidor não pode afirmar nada.
  const realFrom = k.db.from.bind(k.db);
  let armed = true;
  k.db.from = ((table: string) => {
    const b = realFrom(table) as Record<string, (...a: unknown[]) => unknown>;
    if (table === 'tasks' && armed) {
      const origInsert = b.insert;
      b.insert = (p: unknown) => {
        const q = origInsert(p) as Record<string, unknown>;
        const thenOrig = q.then as (r: (v: unknown) => void, j?: (e: unknown) => void) => unknown;
        q.then = (res: (v: unknown) => void, rej?: (e: unknown) => void) => thenOrig((v) => { armed = false; res({ data: null, error: { message: 'fetch failed' } }); void v; }, rej);
        return q;
      };
    }
    return b;
  }) as never;
  const first = await k.call('POST', '/v1/tasks', { body, idem: 'idem-timeout-1' });
  eq(first.status, 503);
  eq(first.json.error.code, 'outcome_unknown');
  eq(first.json.error.outcome_unknown, true);
  assert(first.json.error.details.audit_id);
  eq(k.db.T('tasks').length, 1, 'a linha foi gravada de fato');
  eq(k.db.T('muse_audit')[0].status, 'pending', 'auditoria deve ficar pendente, não “falhou”');
  // Retry com a mesma chave: a tentativa antiga ainda está em andamento → pede para aguardar (sem refazer às cegas)
  const early = await k.call('POST', '/v1/tasks', { body, idem: 'idem-timeout-1' });
  eq(early.status, 409);
  eq(early.json.error.code, 'request_in_progress');
  // Passado o prazo, refazer é seguro: o id é determinístico, então NÃO duplica
  k.db.T('muse_idempotency')[0].started_at = new Date(Date.now() - 120_000).toISOString();
  const retry = await k.call('POST', '/v1/tasks', { body, idem: 'idem-timeout-1' });
  eq(retry.status, 201);
  eq(k.db.T('tasks').length, 1, 'retry duplicou a tarefa');
  eq(k.db.T('muse_audit').length, 1);
  eq(k.db.T('muse_audit')[0].status, 'applied');
});

Deno.test('falha definitiva do banco: erro claro, nada aplicado e a chave de idempotência é liberada', async () => {
  const k = await kit();
  k.db.failOnce('tasks', 'insert', { code: '23514', message: 'check violation' });
  const r = await k.call('POST', '/v1/tasks', { body: { title: 'x' }, idem: 'idem-fail-0001' });
  eq(r.status, 422);
  eq(r.json.error.outcome_unknown, undefined);
  eq(k.db.T('muse_idempotency').length, 0, 'chave deveria ter sido liberada');
  eq(k.db.T('muse_audit')[0].status, 'failed');
  eq((await k.call('POST', '/v1/tasks', { body: { title: 'x' }, idem: 'idem-fail-0001' })).status, 201);
});

Deno.test('corpo estrito: campo desconhecido e valor inválido são recusados sem efeito', async () => {
  const k = await kit();
  const r = await k.call('POST', '/v1/tasks', { body: { title: 'x', is_admin: true }, idem: 'idem-strict-01' });
  eq(r.status, 400);
  eq(r.json.error.code, 'invalid_request');
  eq((await k.call('POST', '/v1/tasks', { body: { title: '' }, idem: 'idem-strict-02' })).status, 400);
  eq((await k.call('POST', '/v1/expenses', { body: { amount: 12.345 }, idem: 'idem-strict-03' })).status, 400);
  eq((await k.call('POST', '/v1/expenses', { body: { amount: '1.234,50' }, idem: 'idem-strict-04' })).status, 400);
  eq((await k.call('POST', '/v1/tasks', { key: k.keys.rw, body: '{"x":1' as never, headers: { 'Content-Type': 'application/json' } })).status, 400);
  eq(k.db.T('tasks').length + k.db.T('expenses').length, 0);
});

/* --------------------------------- escrita por domínio --------------------------------- */
Deno.test('tarefa: criar, editar, concluir; evento, lembrete, nota, memória, despesa, meta e andamento', async () => {
  const k = await kit();
  const t = await k.call('POST', '/v1/tasks', { body: { title: 'Fechar contrato', priority: 'urgent' }, idem: 'idem-dom-0001' });
  eq(t.status, 201);
  const id = t.json.entity.id as string;
  const up = await k.call('PATCH', `/v1/tasks/${id}`, { body: { priority: 'low', description: 'revisado' }, idem: 'idem-dom-0002' });
  eq(up.status, 201);
  eq(up.json.result.priority, 'low');
  const done = await k.call('POST', `/v1/tasks/${id}/complete`, { idem: 'idem-dom-0003' });
  eq(done.status, 201);
  eq(k.db.T('tasks')[0].status, 'done');
  eq((await k.call('POST', '/v1/tasks/00000000-0000-4000-8000-000000000000/complete', { idem: 'idem-dom-0004' })).status, 404);
  const ev = await k.call('POST', '/v1/events', { body: { title: 'Call com fornecedor', start_at: '2026-12-23T14:00:00-03:00' }, idem: 'idem-dom-0005' });
  eq(ev.status, 201);
  eq(k.db.T('calendar_events')[0].end_at, '2026-12-23T18:00:00.000Z');
  eq((await k.call('POST', '/v1/events', { body: { title: 'x', start_at: '2026-12-23T14:00:00-03:00', end_at: '2026-12-23T10:00:00-03:00' }, idem: 'idem-dom-0006' })).status, 422);
  const rem = await k.call('POST', '/v1/reminders', { body: { title: 'Ligar', remind_at: new Date(Date.now() + 3600_000).toISOString() }, idem: 'idem-dom-0007' });
  eq(rem.status, 201);
  eq((await k.call('POST', '/v1/reminders', { body: { title: 'Passado', remind_at: '2020-01-01T00:00:00Z' }, idem: 'idem-dom-0008' })).status, 422);
  const note = await k.call('POST', '/v1/notes', { body: { title: 'Ideia', content: 'Cobrar por <b>entrega</b>\n\nSegundo parágrafo', tags: ['produto'] }, idem: 'idem-dom-0009' });
  eq(note.status, 201);
  assertMatch(String(k.db.T('notes')[0].content), /&lt;b&gt;entrega&lt;\/b&gt;/); // HTML escapado
  const nid = note.json.entity.id as string;
  eq((await k.call('PATCH', `/v1/notes/${nid}`, { body: { append: 'Mais um detalhe' }, idem: 'idem-dom-0010' })).status, 201);
  assertMatch(String(k.db.T('notes')[0].content_text), /Mais um detalhe$/);
  eq((await k.call('POST', '/v1/memories', { body: { content: 'Franklin prefere reuniões pela manhã' }, idem: 'idem-dom-0011' })).status, 201);
  const ex = await k.call('POST', '/v1/expenses', { body: { amount: '89,9' , description: 'Hospedagem' }, idem: 'idem-dom-0012' });
  eq(ex.status, 201);
  eq(k.db.T('expenses')[0].amount, 89.9);
  const g = await k.call('POST', '/v1/goals', { body: { title: 'Faturar 50 mil', target: 50000, unit: 'R$' }, idem: 'idem-dom-0013' });
  const gid = g.json.entity.id as string;
  k.db.T('goals')[0].status = 'active'; // o padrão 'active' vem do banco real
  const gu = await k.call('PATCH', `/v1/goals/${gid}`, { body: { current: 50000 }, idem: 'idem-dom-0014' });
  eq(gu.json.result.status, 'achieved');
  const proj = k.db.seed('projects', [{ id: 'p1', user_id: OWNER, name: 'FlyDelivery', status: 'active', deleted_at: null }]);
  void proj;
  const pu = await k.call('POST', '/v1/projects/p1/updates', { body: { note: 'Integração com pagamentos concluída', progress: 60 }, idem: 'idem-dom-0015' });
  eq(pu.status, 404, 'id de projeto precisa ser uuid');
  k.db.T('projects')[0].id = '33333333-3333-4333-8333-333333333333';
  const pu2 = await k.call('POST', '/v1/projects/33333333-3333-4333-8333-333333333333/updates', { body: { note: 'Integração com pagamentos concluída', progress: 60, status: 'paused' }, idem: 'idem-dom-0016' });
  eq(pu2.status, 201);
  eq(k.db.T('projects')[0].status, 'paused');
  eq(k.db.T('project_updates').length, 1);
});

Deno.test('dívidas: pagamento acima do saldo é recusado; pagamento exato quita; retry não paga duas vezes', async () => {
  const k = await kit();
  const d = await k.call('POST', '/v1/debts', { body: { creditor: 'Fornecedor X', original_amount: 1000, due_date: '2026-12-30' }, idem: 'idem-debt-001' });
  eq(d.status, 201);
  const id = d.json.entity.id as string;
  const over = await k.call('POST', `/v1/debts/${id}/payments`, { body: { amount: 1500 }, idem: 'idem-debt-002' });
  eq(over.status, 422);
  eq(over.json.error.code, 'payment_exceeds_balance');
  eq(k.db.T('debt_payments').length, 0);
  const p1 = await k.call('POST', `/v1/debts/${id}/payments`, { body: { amount: 400 }, idem: 'idem-debt-003' });
  eq(p1.status, 201);
  eq(p1.json.result.balance_after, 600);
  const again = await k.call('POST', `/v1/debts/${id}/payments`, { body: { amount: 400 }, idem: 'idem-debt-003' });
  eq(again.json.replayed, true);
  eq(k.db.T('debt_payments').length, 1, 'retry pagou duas vezes');
  const last = await k.call('POST', `/v1/debts/${id}/payments`, { body: { amount: 600 }, idem: 'idem-debt-004' });
  eq(last.json.result.debt_status, 'paid');
  eq(k.db.T('debts')[0].status, 'paid');
  eq((await k.call('POST', `/v1/debts/${id}/payments`, { body: { amount: 1 }, idem: 'idem-debt-005' })).status, 422);
  const detail = await k.call('GET', `/v1/debts/${id}`);
  eq(detail.json.data.balance, 0);
  eq(detail.json.data.payments.length, 2);
});

/* --------------------------------- confirmação de exclusão e massa --------------------------------- */
async function approve(k: Kit, id: string, via = 'app') {
  const c = k.db.T('muse_confirmations').find((x) => x.id === id)!;
  c.status = 'approved';
  c.approved_via = via;
}

Deno.test('exclusão exige confirmação aprovada, de uso único, presa à ação e ao conteúdo', async () => {
  const k = await kit();
  const [a, b] = ['Tarefa A', 'Tarefa B'].map((title, i) => ({ id: `0000000${i + 1}-0000-4000-8000-000000000000`, user_id: OWNER, title, status: 'todo', deleted_at: null }));
  k.db.seed('tasks', [a, b]);
  // 1) sem confirmação: 409, nada é excluído e a confirmação nasce pendente
  const r1 = await k.call('DELETE', `/v1/tasks/${a.id}`, { idem: 'idem-del-0001' });
  eq(r1.status, 409);
  eq(r1.json.error.code, 'confirmation_required');
  const cid = r1.json.error.details.confirmation.id as string;
  assertMatch(r1.json.error.details.confirmation.summary, /Tarefa A/);
  eq(k.db.T('tasks').find((t) => t.id === a.id)!.deleted_at, null);
  eq(k.db.T('muse_idempotency').length, 0, 'a chave deve ficar livre');
  // dry_run mostra o que seria feito e que exige confirmação
  const dry = await k.call('DELETE', `/v1/tasks/${a.id}?dry_run=true`);
  eq(dry.json.requires_confirmation, true);
  // 2) pendente: ainda não vale
  const r2 = await k.call('DELETE', `/v1/tasks/${a.id}`, { idem: 'idem-del-0002', headers: { 'X-Confirmation-Id': cid } });
  eq(r2.status, 409);
  eq(r2.json.error.code, 'confirmation_pending');
  // 3) aprovada, mas para OUTRA tarefa: recusada
  await approve(k, cid);
  const r3 = await k.call('DELETE', `/v1/tasks/${b.id}`, { idem: 'idem-del-0003', headers: { 'X-Confirmation-Id': cid } });
  eq(r3.status, 403);
  eq(r3.json.error.code, 'confirmation_mismatch');
  eq(k.db.T('tasks').find((t) => t.id === b.id)!.deleted_at, null);
  // 4) aprovada para esta tarefa: executa
  const r4 = await k.call('DELETE', `/v1/tasks/${a.id}`, { idem: 'idem-del-0004', headers: { 'X-Confirmation-Id': cid } });
  eq(r4.status, 201);
  ne(k.db.T('tasks').find((t) => t.id === a.id)!.deleted_at, null);
  eq(r4.json.reversible, true);
  // 5) uso único: não serve de novo
  const r5 = await k.call('DELETE', `/v1/tasks/${a.id}`, { idem: 'idem-del-0005', headers: { 'X-Confirmation-Id': cid } });
  assert(r5.status >= 400);
  // 6) confirmação expirada
  const r6 = await k.call('DELETE', `/v1/tasks/${b.id}`, { idem: 'idem-del-0006' });
  const cid2 = r6.json.error.details.confirmation.id as string;
  await approve(k, cid2);
  k.db.T('muse_confirmations').find((x) => x.id === cid2)!.expires_at = new Date(Date.now() - 1000).toISOString();
  const r7 = await k.call('DELETE', `/v1/tasks/${b.id}`, { idem: 'idem-del-0007', headers: { 'X-Confirmation-Id': cid2 } });
  eq(r7.status, 410);
  eq(r7.json.error.code, 'confirmation_expired');
  eq(k.db.T('tasks').find((t) => t.id === b.id)!.deleted_at, null);
  // 7) retry da execução bem-sucedida com a mesma Idempotency-Key devolve o resultado, sem exigir nova confirmação
  const r8 = await k.call('DELETE', `/v1/tasks/${a.id}`, { idem: 'idem-del-0004', headers: { 'X-Confirmation-Id': cid } });
  eq(r8.json.replayed, true);
});

Deno.test('excluir, cancelar ou remarcar pelo Muse leva os lembretes junto (nada de aviso de item excluído)', async () => {
  const k = await kit();
  const day = 86_400_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const due = Math.ceil(Date.now() / day + 2) * day;
  const item = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;
  const task = (n: number, title: string) => ({ id: item(n), user_id: OWNER, title, status: 'todo', due_at: iso(due), all_day: false, deleted_at: null });
  k.db.seed('tasks', [task(1, 'Excluir'), task(2, 'Cancelar'), task(3, 'Remarcar')]);
  k.db.seed('calendar_events', [{ id: item(4), user_id: OWNER, title: 'Evento', start_at: iso(due), end_at: iso(due + 3600_000), all_day: false, deleted_at: null }]);
  k.db.seed('reminders', [1, 2, 3, 4].map((n) => ({ id: `r${n}`, user_id: OWNER, entity_id: item(n), title: 'Aviso', status: 'pending', remind_at: iso(due - 1800_000) })));
  const reminder = (n: number) => k.db.T('reminders').find((r) => r.id === `r${n}`)!;
  const remove = async (path: string, idem: string) => {
    const ask = await k.call('DELETE', path, { idem: `${idem}-a` });
    const cid = ask.json.error.details.confirmation.id as string;
    await approve(k, cid);
    eq((await k.call('DELETE', path, { idem: `${idem}-b`, headers: { 'X-Confirmation-Id': cid } })).status, 201);
  };
  await remove(`/v1/tasks/${item(1)}`, 'idem-rem-0001');
  eq(reminder(1).status, 'cancelled');
  eq((await k.call('PATCH', `/v1/tasks/${item(2)}`, { body: { status: 'cancelled' }, idem: 'idem-rem-0002' })).status, 201);
  eq(reminder(2).status, 'cancelled');
  eq((await k.call('PATCH', `/v1/tasks/${item(3)}`, { body: { due_at: iso(due + day) }, idem: 'idem-rem-0003' })).status, 201);
  eq([reminder(3).status, reminder(3).remind_at], ['pending', iso(due + day - 1800_000)]);
  await remove(`/v1/events/${item(4)}`, 'idem-rem-0004');
  eq(reminder(4).status, 'cancelled');
});

Deno.test('alteração em massa exige confirmação e é tudo-ou-nada', async () => {
  const k = await kit();
  const ids = [1, 2, 3].map((i) => `0000000${i}-0000-4000-8000-000000000000`);
  k.db.seed('tasks', ids.map((id, i) => ({ id, user_id: OWNER, title: `T${i}`, status: 'todo', deleted_at: null })));
  const r = await k.call('POST', '/v1/tasks/bulk', { body: { action: 'complete', ids }, idem: 'idem-bulk-001' });
  eq(r.status, 409);
  eq(r.json.error.code, 'confirmation_required');
  assert(k.db.T('tasks').every((t) => t.status === 'todo'));
  // id inexistente: nada é alterado
  const missing = await k.call('POST', '/v1/tasks/bulk', { body: { action: 'delete', ids: [ids[0], '09999999-0000-4000-8000-000000000000'] }, idem: 'idem-bulk-002' });
  eq(missing.json.error.code, 'some_not_found');
  await approve(k, r.json.error.details.confirmation.id);
  const ok = await k.call('POST', '/v1/tasks/bulk', { body: { action: 'complete', ids }, idem: 'idem-bulk-003', headers: { 'X-Confirmation-Id': r.json.error.details.confirmation.id } });
  eq(ok.status, 201);
  assert(k.db.T('tasks').every((t) => t.status === 'done'));
  eq((await k.call('POST', '/v1/tasks/bulk', { body: { action: 'delete', ids: [ids[0]] }, idem: 'idem-bulk-004' })).status, 400, 'massa exige 2 ou mais');
});

Deno.test('aprovação por repasse só existe se o Franklin ativar; a frase fica registrada', async () => {
  const k = await kit();
  const t = { id: '0000000a-0000-4000-8000-000000000000', user_id: OWNER, title: 'Apagar isto', status: 'todo', deleted_at: null };
  k.db.seed('tasks', [t]);
  const r = await k.call('DELETE', `/v1/tasks/${t.id}`, { idem: 'idem-relay-001' });
  const cid = r.json.error.details.confirmation.id as string;
  assertMatch(r.json.error.details.confirmation.how_to_approve, /aplicativo Jarvis/);
  const denied = await k.call('POST', `/v1/confirmations/${cid}/relay-approve`, { body: { user_statement: 'sim, pode apagar' } });
  eq(denied.status, 403);
  eq(denied.json.error.code, 'relay_not_allowed');
  k.db.seed('muse_settings', [{ user_id: OWNER, confirm_mode: 'relay', webhook_enabled: false }]);
  const okay = await k.call('POST', `/v1/confirmations/${cid}/relay-approve`, { body: { user_statement: 'sim, pode apagar' } });
  eq(okay.status, 200);
  eq(k.db.T('muse_confirmations')[0].user_statement, 'sim, pode apagar');
  eq(k.db.T('muse_confirmations')[0].approved_via, 'relay');
  const done = await k.call('DELETE', `/v1/tasks/${t.id}`, { idem: 'idem-relay-002', headers: { 'X-Confirmation-Id': cid } });
  eq(done.status, 201);
  eq((await k.call('GET', `/v1/confirmations/${cid}`)).json.data.status, 'consumed');
});

Deno.test('desfazer: reverte a ação auditada (com confirmação) e marca como desfeita', async () => {
  const k = await kit();
  const c = await k.call('POST', '/v1/tasks', { body: { title: 'Criada pelo Muse' }, idem: 'idem-undo-001' });
  const auditId = c.json.audit_id as string;
  eq(c.json.reversible, true);
  const r = await k.call('POST', `/v1/audit/${auditId}/undo`, { idem: 'idem-undo-002' });
  eq(r.json.error.code, 'confirmation_required');
  await approve(k, r.json.error.details.confirmation.id);
  const ok = await k.call('POST', `/v1/audit/${auditId}/undo`, { idem: 'idem-undo-003', headers: { 'X-Confirmation-Id': r.json.error.details.confirmation.id } });
  eq(ok.status, 201);
  ne(k.db.T('tasks')[0].deleted_at, null);
  eq(k.db.T('muse_audit').find((a) => a.id === auditId)!.status, 'undone');
  eq((await k.call('POST', `/v1/audit/${auditId}/undo`, { idem: 'idem-undo-004' })).json.error.code, 'not_undoable');
});

/* --------------------------------- chaves salvas: só metadados --------------------------------- */
Deno.test('chaves salvas: metadados sem valor — nada de value_enc, hash ou prefixo', async () => {
  const k = await kit();
  const SECRET = 'v1:SEGREDO-CIFRADO-NAO-PODE-VAZAR:xyz';
  k.db.seed('automation_connections', [{ id: 'c1', user_id: OWNER, name: 'n8n Connectfly', status: 'connected', last_checked_at: '2026-12-20T10:00:00Z' }]);
  k.db.seed('connected_projects', [{ id: 'pr1', user_id: OWNER, name: 'FlyDelivery', status: 'healthy', enabled: true, scopes: ['metrics:read'], last_health_at: '2026-12-21T09:00:00Z' }]);
  k.db.seed('integration_secrets', [
    { user_id: OWNER, owner_type: 'automation_connection', owner_id: 'c1', name: 'api_key', value_enc: SECRET, updated_at: '2026-12-01T00:00:00Z' },
    { user_id: OWNER, owner_type: 'connected_project', owner_id: 'pr1', name: 'project_token', value_enc: SECRET },
    { user_id: OWNER, owner_type: 'muse_key', owner_id: 'whatever', name: 'muse_webhook', value_enc: SECRET },
  ]);
  const r = await k.call('GET', '/v1/integrations/keys');
  eq(r.status, 200);
  const text = JSON.stringify(r.json);
  for (const forbidden of [SECRET, 'value_enc', 'token_hash', 'SEGREDO', k.keys.rw, k.keys.rw.slice(0, 8)]) assert(!text.includes(forbidden), `vazou: ${forbidden}`);
  const services = r.json.data.map((d: { service: string }) => d.service);
  assert(services.includes('n8n Connectfly') && services.includes('FlyDelivery'));
  assert(!r.json.data.some((d: { kind: string }) => d.kind === 'muse_webhook'), 'segredo interno do webhook não deve ser listado');
  const item = r.json.data.find((d: { service: string }) => d.service === 'FlyDelivery');
  for (const f of ['service', 'purpose', 'scopes', 'valid_until', 'last_used_at', 'active']) assert(f in item, `faltou ${f}`);
  eq(item.scopes, ['metrics:read']);
  eq(item.active, true);
  // O código nunca pede colunas secretas ao banco.
  for (const s of k.db.selects) {
    if (s.table === 'integration_secrets') assert(!s.cols.includes('value_enc') && s.cols !== '*', `select de segredos: ${s.cols}`);
    if (s.table === 'api_tokens') assert(!s.cols.includes('token_hash') && !s.cols.includes('token_prefix') && s.cols !== '*', `select de chaves: ${s.cols}`);
  }
  // O endpoint de conta também nunca devolve a chave.
  assert(!JSON.stringify((await k.call('GET', '/v1/me')).json).includes(k.keys.rw));
  assert(!JSON.stringify((await k.call('GET', '/v1/integrations/projects')).json).includes('base_url'));
});

Deno.test('uso da chave pelo servidor: o Muse recebe só o resultado; ação sensível exige escopo e confirmação', async () => {
  const k = await kit();
  const pid = '44444444-4444-4444-8444-444444444444';
  k.db.seed('connected_projects', [{ id: pid, user_id: OWNER, name: 'FlyDelivery', enabled: true, status: 'healthy', capabilities: [
    { id: 'metrics.summary', name: 'Indicadores', risk: 'read' }, { id: 'tasks.create', name: 'Criar', risk: 'reversible' }, { id: 'orders.cancel', name: 'Cancelar', risk: 'destructive' },
  ] }]);
  const read = await k.call('POST', `/v1/integrations/projects/${pid}/actions/metrics.summary`, { key: k.keys.ro, body: {} });
  eq(read.status, 200);
  eq(read.json.data, { total: 42 });
  eq(k.svcCalls.length, 1);
  assert(!JSON.stringify(read.json).includes('token'), 'a resposta não pode citar token');
  eq((await k.call('POST', `/v1/integrations/projects/${pid}/actions/tasks.create`, { key: k.keys.ro, body: {}, idem: 'idem-proj-0001' })).status, 403);
  const destructive = await k.call('POST', `/v1/integrations/projects/${pid}/actions/orders.cancel`, { body: { input: { order: 7 } }, idem: 'idem-proj-0002' });
  eq(destructive.json.error.code, 'confirmation_required');
  eq(k.svcCalls.length, 1, 'ação destrutiva não pode executar sem confirmação');
  eq((await k.call('POST', `/v1/integrations/projects/${pid}/actions/nao.existe`, { body: {} })).json.error.code, 'unknown_capability');
  const rev = await k.call('POST', `/v1/integrations/projects/${pid}/actions/tasks.create`, { body: { input: { title: 'x' } }, idem: 'idem-proj-0003' });
  eq(rev.status, 201);
  eq((k.svcCalls.at(-1) as { confirmed: boolean }).confirmed, false);
});

Deno.test('automação: execução entra na fila e “aceito” não é “concluído”', async () => {
  const k = await kit();
  const aid = '55555555-5555-4555-8555-555555555555';
  k.db.seed('automations', [{ id: aid, user_id: OWNER, name: 'Relatório', enabled: true, risk: 'read', requires_confirmation: false }]);
  const r = await k.call('POST', `/v1/integrations/automations/${aid}/runs`, { body: { input: { periodo: 'semana' } }, idem: 'idem-auto-0001' });
  eq(r.status, 201);
  eq(r.json.result.finished, false);
  eq((k.svcCalls.at(-1) as { idempotencyKey: string }).idempotencyKey, 'muse:idem-auto-0001');
  k.db.T('automations')[0].requires_confirmation = true;
  eq((await k.call('POST', `/v1/integrations/automations/${aid}/runs`, { body: {}, idem: 'idem-auto-0002' })).json.error.code, 'confirmation_required');
});

Deno.test('rotas desconhecidas e métodos errados são honestos', async () => {
  const k = await kit();
  eq((await k.call('GET', '/v1/nada')).json.error.code, 'route_not_found');
  eq((await k.call('PUT', '/v1/tasks', { body: {} })).json.error.code, 'method_not_allowed');
  const big = await k.call('POST', '/v1/notes', { body: { content: 'x'.repeat(70_000) }, idem: 'idem-big-0001' });
  eq(big.status, 413);
});
