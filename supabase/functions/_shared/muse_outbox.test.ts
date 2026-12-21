// Testes do webhook Jarvis → Muse e da administração de chaves (Deno).
import { ok as assert, deepStrictEqual as eq, match as assertMatch, rejects } from 'node:assert/strict';
import { verifySignature } from '../../../src/core/integration/contract.ts';
const { FakeDb, sha256 } = await import('./muse/testdb.ts');
const { scanMuseEvents, processMuseOutbox, deriveWebhookSecret, enqueueTestPing, MAX_ATTEMPTS } = await import('./muse/outbox.ts');
const { createMuseKey, revokeMuseKey, saveMuseSettings } = await import('./muse/keys.ts');
const { authenticate } = await import('./muse/auth.ts');

const U = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-21T12:00:00Z');

function setup() {
  const db = new FakeDb();
  db.seed('muse_settings', [{ user_id: U, webhook_url: 'https://muse.example.com/hook', webhook_enabled: true, notify_task_hours: 24, notify_debt_days: 3, confirm_mode: 'app' }]);
  return db;
}
const secrets = new Map<string, string>();
const store = { put: (u: string, k: string, s: string) => { secrets.set(`${u}:${k}`, s); return Promise.resolve(); } };
const deps = (db: InstanceType<typeof FakeDb>, send: (u: string, i: RequestInit) => Promise<Response>, now = NOW) => ({
  clock: (db.nowMs = now.getTime()), db: db as never, now, send, getWebhookSecret: (u: string, k: string) => Promise.resolve(secrets.get(`${u}:${k}`) ?? null),
});

Deno.test('chave do Muse: nasce no servidor, aparece uma vez, só o hash é guardado; limites de validade e escopo', async () => {
  const db = setup();
  const k = await createMuseKey(db as never, store, U, { name: 'Muse', scopes: ['jarvis:read', 'jarvis:write'], days: 30 }, NOW);
  assertMatch(k.key, /^jmu_[A-Za-z0-9_-]{43}$/);
  const row = db.T('api_tokens')[0];
  eq(row.token_hash, await sha256(k.key));
  assert(!JSON.stringify(db.T('api_tokens')).includes(k.key), 'chave bruta guardada no banco!');
  assert(!JSON.stringify([...secrets.values()]).includes(k.key), 'chave bruta guardada no cofre!');
  eq(row.kind, 'muse');
  eq(row.expires_at, '2027-01-20T12:00:00.000Z');
  await rejects(createMuseKey(db as never, store, U, { name: 'x', scopes: ['jarvis:read'], days: 0 }, NOW), { code: 'invalid_request' });
  await rejects(createMuseKey(db as never, store, U, { name: 'x', scopes: ['jarvis:read'], days: 366 }, NOW), { code: 'invalid_request' });
  await rejects(createMuseKey(db as never, store, U, { name: 'x', scopes: ['admin' as never], days: 5 }, NOW), { code: 'invalid_request' });
  await rejects(createMuseKey(db as never, store, U, { name: 'x', scopes: [], days: 5 }, NOW), { code: 'invalid_request' });
  // a chave nova autentica; depois de revogar, falha imediatamente
  const env = { allowedUserId: U, rateReadPerMin: 100, rateWritePerMin: 100 };
  const mk = (key: string) => new Request('https://x/v1/me', { headers: { Authorization: `Bearer ${key}` } });
  eq((await authenticate(mk(k.key), db as never, env as never)).userId, U);
  await revokeMuseKey(db as never, U, k.id, NOW);
  await rejects(authenticate(mk(k.key), db as never, env as never), { code: 'key_revoked' });
  eq(secrets.has(`${U}:${k.id}`), true, 'segredo do webhook é do cofre fake; revogação apaga a linha real');
  await rejects(revokeMuseKey(db as never, U, k.id, NOW), { code: 'not_found' });
});

Deno.test('segredo do webhook derivado da chave: o Muse recalcula e verifica a assinatura', async () => {
  const a = await deriveWebhookSecret('jmu_abc');
  eq(a, await deriveWebhookSecret('jmu_abc'));
  assert(a !== (await deriveWebhookSecret('jmu_abd')));
  assertMatch(a, /^[0-9a-f]{64}$/);
});

Deno.test('configurações: URL do webhook passa pelo bloqueio de SSRF', async () => {
  const db = setup();
  for (const bad of ['http://muse.example.com/x', 'https://127.0.0.1/x', 'https://169.254.169.254/latest', 'https://localhost/x', 'https://10.0.0.5/x', 'https://muse.example.com:8443/x'])
    await rejects(saveMuseSettings(db as never, U, { webhook_url: bad }), { code: 'unsafe_url' }, bad);
  const ok = await saveMuseSettings(db as never, U, { webhook_url: 'https://muse.example.com/hook2', confirm_mode: 'relay' });
  eq(ok.confirm_mode, 'relay');
});

Deno.test('varredura: tarefa, dívida e alerta crítico entram na fila uma única vez (dedupe por correlation_id)', async () => {
  const db = setup();
  db.seed('tasks', [
    { id: 't1', user_id: U, title: 'Enviar NF', status: 'todo', due_at: '2026-12-21T20:00:00Z', deleted_at: null },
    { id: 't2', user_id: U, title: 'Longe', status: 'todo', due_at: '2027-02-01T20:00:00Z', deleted_at: null },
    { id: 't3', user_id: U, title: 'Feita', status: 'done', due_at: '2026-12-21T20:00:00Z', deleted_at: null },
  ]);
  db.seed('debts', [
    { id: 'd1', user_id: U, creditor: 'Fornecedor', original_amount: 500, currency: 'BRL', due_date: '2026-12-23', status: 'open' },
    { id: 'd2', user_id: U, creditor: 'Atrasada', original_amount: 80, currency: 'BRL', due_date: '2026-12-18', status: 'open' },
  ]);
  db.seed('debt_payments', [{ user_id: U, debt_id: 'd1', amount: 100 }]);
  db.seed('alerts', [{ id: 'a1', user_id: U, severity: 'critical', title: 'Servidor fora', body: 'x', source: 'monitor', created_at: '2026-12-21T10:00:00Z', read_at: null }, { id: 'a2', user_id: U, severity: 'info', title: 'i', created_at: '2026-12-21T10:00:00Z', read_at: null }]);
  const d = deps(db, () => Promise.resolve(new Response('ok')));
  eq(await scanMuseEvents(d), 4);
  eq(await scanMuseEvents(d), 0, 'segunda varredura não pode duplicar');
  const ids = db.T('muse_outbox').map((e) => e.correlation_id as string).sort();
  eq(ids, ['alert.critical:a1', 'debt.due:d1:2026-12-23', 'debt.due:d2:2026-12-18:overdue', 'task.due:t1:2026-12-21T20:00:00Z']);
  const d1 = db.T('muse_outbox').find((e) => e.correlation_id === 'debt.due:d1:2026-12-23')!;
  eq((d1.payload as { balance: number }).balance, 400, 'saldo = valor − pagamentos');
});

Deno.test('sem disparo em massa: teto por varredura e por dia; webhook desligado não varre', async () => {
  const db = setup();
  db.seed('tasks', Array.from({ length: 50 }, (_, i) => ({ id: `t${i}`, user_id: U, title: `T${i}`, status: 'todo', due_at: '2026-12-21T20:00:00Z', deleted_at: null })));
  const d = deps(db, () => Promise.resolve(new Response('ok')));
  eq(await scanMuseEvents(d), 20);
  db.T('muse_settings')[0].webhook_enabled = false;
  eq(await scanMuseEvents(d), 0);
});

Deno.test('envio: assinatura HMAC + timestamp verificáveis com o segredo derivado; replay antigo é recusado', async () => {
  const db = setup();
  const key = await createMuseKey(db as never, store, U, { name: 'Muse', scopes: ['jarvis:read'], days: 30 }, NOW);
  db.seed('alerts', [{ id: 'a1', user_id: U, severity: 'critical', title: 'Alerta', body: 'b', source: 's', created_at: '2026-12-21T10:00:00Z', read_at: null }]);
  await scanMuseEvents(deps(db, () => Promise.resolve(new Response('ok'))));
  let captured: { url: string; init: RequestInit } | null = null;
  const stats = await processMuseOutbox(deps(db, (url, init) => { captured = { url, init }; return Promise.resolve(new Response('{}', { status: 200 })); }));
  eq(stats.sent, 1);
  const c = captured as unknown as { url: string; init: RequestInit };
  eq(c.url, 'https://muse.example.com/hook');
  const h = c.init.headers as Record<string, string>;
  const body = c.init.body as string;
  const secret = await deriveWebhookSecret(key.key); // o Muse faz o mesmo com a chave do cofre dele
  eq(await verifySignature(secret, h['X-Jarvis-Timestamp'], h['X-Jarvis-Signature'], body, NOW.getTime()), { ok: true });
  eq((await verifySignature(secret, h['X-Jarvis-Timestamp'], h['X-Jarvis-Signature'], body + ' ', NOW.getTime())).ok, false, 'corpo adulterado');
  eq((await verifySignature(secret, h['X-Jarvis-Timestamp'], h['X-Jarvis-Signature'], body, NOW.getTime() + 10 * 60_000)), { ok: false, reason: 'stale' });
  const parsed = JSON.parse(body);
  eq(parsed.correlation_id, 'alert.critical:a1');
  eq(parsed.event_id, h['X-Jarvis-Event-Id']);
  assert(!body.includes(key.key) && !JSON.stringify(h).includes(key.key), 'chave não pode ir no webhook');
  eq(db.T('muse_outbox')[0].status, 'sent');
  eq((await processMuseOutbox(deps(db, () => { throw new Error('não deveria enviar de novo'); }))).sent, 0);
});

Deno.test('retry com backoff em 5xx/rede; recusa 4xx é definitiva e gera alerta; limite vira “dead” com alerta', async () => {
  const db = setup();
  await createMuseKey(db as never, store, U, { name: 'Muse', scopes: ['jarvis:read'], days: 30 }, NOW);
  await enqueueTestPing(db as never, U, NOW);
  // 1) 503 → volta para a fila com próxima tentativa no futuro
  let r = await processMuseOutbox(deps(db, () => Promise.resolve(new Response('x', { status: 503 }))));
  eq(r.retried, 1);
  const ev = db.T('muse_outbox')[0];
  eq(ev.status, 'queued');
  assert(new Date(ev.next_attempt_at as string).getTime() > NOW.getTime());
  eq(r.sent + r.dead, 0);
  // ainda não venceu: nada é reivindicado
  r = await processMuseOutbox(deps(db, () => Promise.reject(new Error('não deveria enviar'))));
  eq(r, { sent: 0, retried: 0, dead: 0, cancelled: 0 });
  // 2) erro de rede, depois do prazo → retry de novo; sucesso → sent, mesmo event_id
  const later = new Date(NOW.getTime() + 20 * 60_000);
  r = await processMuseOutbox(deps(db, () => Promise.reject(new Error('fetch failed')), later));
  eq(r.retried, 1);
  const later2 = new Date(later.getTime() + 20 * 60_000);
  let seenId = '';
  r = await processMuseOutbox(deps(db, (_u, i) => { seenId = (i.headers as Record<string, string>)['X-Jarvis-Event-Id']; return Promise.resolve(new Response(null, { status: 204 })); }, later2));
  eq(r.sent, 1);
  eq(seenId, ev.id);
  // 3) 4xx definitivo → dead + alerta
  await enqueueTestPing(db as never, U, new Date(NOW.getTime() + 1));
  r = await processMuseOutbox(deps(db, () => Promise.resolve(new Response('no', { status: 401 })), later2));
  eq(r.dead, 1);
  const al = db.T('alerts').find((a) => a.source === 'muse');
  assert(al, 'faltou alerta de entrega falha');
  eq(al!.user_id, U);
  // 4) estoura tentativas
  db.T('muse_outbox').length = 0;
  await enqueueTestPing(db as never, U, new Date(NOW.getTime() + 2));
  db.T('muse_outbox')[0].attempts = MAX_ATTEMPTS - 1; // claim incrementa
  r = await processMuseOutbox(deps(db, () => Promise.resolve(new Response('x', { status: 500 })), later2));
  eq(r.dead, 1);
  eq(db.T('muse_outbox')[0].status, 'dead');
});

Deno.test('webhook desativado ou sem chave ativa: não envia (cancela/espera), nunca envia sem assinar', async () => {
  const db = setup();
  await enqueueTestPing(db as never, U, NOW);
  const never = () => Promise.reject(new Error('não pode enviar'));
  // sem chave ativa → fica na fila, com motivo
  let r = await processMuseOutbox(deps(db, never));
  eq(r.retried, 1);
  assertMatch(String(db.T('muse_outbox')[0].last_error), /nenhuma chave ativa/);
  // webhook desligado → cancelado
  db.T('muse_settings')[0].webhook_enabled = false;
  r = await processMuseOutbox(deps(db, never, new Date(NOW.getTime() + 3600_000)));
  eq(r.cancelled, 1);
});

Deno.test('destino interno bloqueado na hora do envio (SSRF) vira dead, sem tentar de novo', async () => {
  const db = setup();
  await createMuseKey(db as never, store, U, { name: 'Muse', scopes: ['jarvis:read'], days: 30 }, NOW);
  await enqueueTestPing(db as never, U, NOW);
  const { UnsafeUrlError } = await import('./ssrf.ts');
  const r = await processMuseOutbox(deps(db, () => Promise.reject(new UnsafeUrlError('o domínio aponta para um endereço interno'))));
  eq(r.dead, 1);
});
