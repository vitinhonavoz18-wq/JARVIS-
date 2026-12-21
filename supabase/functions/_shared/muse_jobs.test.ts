// Delegação Jarvis → Muse (Deno). As transições e tetos do banco são testados em supabase/tests/muse_jobs_test.sql.
import { ok as assert, deepStrictEqual as eq, rejects } from 'node:assert/strict';
import { encryptSecret, importMasterKey } from '../../../src/core/integration/crypto.ts';
import type { ApiDeps } from './muse/api.ts';
const { handle } = await import('./muse/api.ts');
const { FakeDb, sha256 } = await import('./muse/testdb.ts');
const { createJob, decideJob } = await import('./muse/jobs.ts');
const { createMuseKey } = await import('./muse/keys.ts');

const U = '11111111-1111-4111-8111-111111111111';
const JOB = '5b000000-0000-4000-8000-000000000001';
const KEY = `jmu_${'k'.repeat(43)}`;
const NOW = new Date();
const T0 = '2026-12-21T10:00:00.000Z';

async function kit(job: Record<string, unknown> = {}, ready?: () => Promise<boolean>) {
  const db = new FakeDb();
  db.seed('api_tokens', [{ user_id: U, kind: 'muse', token_hash: await sha256(KEY), scopes: ['jarvis:read', 'jarvis:write'], expires_at: new Date(Date.now() + 86_400_000).toISOString(), revoked_at: null }]);
  db.seed('muse_jobs', [{ id: JOB, user_id: U, title: 'Pesquisar', instructions: 'x', status: 'queued', attempt: 1, progress: null, message: null, result: null, updated_at: T0, ...job }]);
  const deps = { db: db as never, env: { allowedUserId: U, rateReadPerMin: 1000, rateWritePerMin: 1000 }, svc: {} as ApiDeps['svc'], ready };
  const call = async (method: string, path: string, body?: unknown, idem: string = crypto.randomUUID()) => {
    const res = await handle(new Request(`https://j.test/functions/v1/muse-api${path}`, { method, headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': idem }, body: body ? JSON.stringify(body) : undefined }), deps);
    return { status: res.status, json: await res.json() };
  };
  return { db, call, job: () => db.T('muse_jobs').find((j) => j.id === JOB)! };
}

Deno.test('Muse lê a tarefa, informa andamento e devolve o resultado; repetir não duplica', async () => {
  const k = await kit();
  eq((await k.call('GET', '/v1/jobs')).json.data.length, 1);
  eq((await k.call('POST', `/v1/jobs/${JOB}/status`, { attempt: 1, status: 'running', progress: 40 })).status, 201);
  eq(k.job().progress, 40);
  const done = { attempt: 1, status: 'succeeded', result: 'Fornecedor B' };
  eq((await k.call('POST', `/v1/jobs/${JOB}/status`, done, 'idem-final-1')).status, 201);
  eq((await k.call('POST', `/v1/jobs/${JOB}/status`, done, 'idem-final-1')).json.replayed, true);
  eq(k.job().result, 'Fornecedor B');
  eq((await k.call('POST', `/v1/jobs/${JOB}/status`, { attempt: 1, status: 'failed', message: 'x' })).json.error.code, 'job_finished');
});

Deno.test('passo crítico: o Muse pede aprovação e não consegue se aprovar', async () => {
  const k = await kit({ status: 'running' });
  eq((await k.call('POST', `/v1/jobs/${JOB}/status`, { attempt: 1, status: 'waiting_approval', message: 'Posso comprar?' })).status, 201);
  for (const b of [{ status: 'running' }, { status: 'succeeded', result: 'comprei' }]) {
    eq((await k.call('POST', `/v1/jobs/${JOB}/status`, { attempt: 1, ...b })).json.error.code, 'approval_pending');
  }
  await rejects(decideJob(k.db as never, U, JOB, 'approve', '2020-01-01T00:00:00Z', NOW), /mudou/);
  eq((await decideJob(k.db as never, U, JOB, 'approve', T0, NOW)).status, 'running');
  eq(k.job().last_actor, 'user');
});

Deno.test('tentativa antiga, corpo inválido, tarefa alheia e criação pelo Muse são recusados', async () => {
  const k = await kit({ attempt: 2 });
  eq((await k.call('POST', `/v1/jobs/${JOB}/status`, { attempt: 1, status: 'running' })).json.error.code, 'stale_attempt');
  eq((await k.call('POST', `/v1/jobs/${JOB}/status`, { attempt: 2, status: 'succeeded' })).status, 400);
  eq((await k.call('POST', '/v1/jobs', { title: 'laço' })).status, 405);
  k.job().user_id = 'outro';
  eq((await k.call('GET', `/v1/jobs/${JOB}`)).status, 404);
  eq((await k.call('POST', `/v1/jobs/${JOB}/status`, { attempt: 2, status: 'running' })).status, 404);
});

Deno.test('falha do banco ao listar tarefas é erro, não lista vazia', async () => {
  const k = await kit();
  k.db.failOnce('muse_jobs', 'select', { code: 'XX000', message: 'x' });
  const r = await k.call('GET', '/v1/jobs');
  assert(r.status >= 500 && !('data' in r.json));
});

Deno.test('delegar exige o Muse conectado; reenvio cria nova tentativa', async () => {
  const k = await kit({ status: 'failed' });
  const j = { id: crypto.randomUUID(), title: 'T', instructions: 'I', deadline_hours: 24, origin: 'app' as const };
  eq((await createJob(k.db as never, U, j, NOW)).id, j.id);
  eq((await decideJob(k.db as never, U, JOB, 'retry', T0, NOW)).attempt, 2);
  k.db.T('api_tokens')[0].revoked_at = NOW.toISOString();
  await rejects(createJob(k.db as never, U, { ...j, id: crypto.randomUUID() }, NOW), /não está conectado/);
});

Deno.test('sem criptografia nenhuma chave órfã fica ativa; /health informa se está pronto', async () => {
  const db = new FakeDb();
  await rejects(createMuseKey(db as never, { put: () => Promise.reject(new Error('sem chave')) }, U, { name: 'M', scopes: ['jarvis:read'], days: 30 }, NOW), /Nenhuma chave foi criada/);
  eq(db.T('api_tokens').length, 0);
  eq((await (await kit({}, () => Promise.resolve(false))).call('GET', '/health')).json.ready, false);
  eq((await (await kit({}, () => Promise.reject(new Error('x')))).call('GET', '/health')).json.ready, false);
});

Deno.test('criptografia: autoteste aprova chave de 32 bytes, dado adulterado e chave curta são recusados', async () => {
  const k32 = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  Deno.env.set('INTEGRATIONS_ENCRYPTION_KEY', k32);
  const { encryptionReady } = await import('./automation.ts');
  eq(await encryptionReady(), true);
  const { decryptSecret } = await import('../../../src/core/integration/crypto.ts');
  const key = await importMasterKey(k32);
  const enc = await encryptSecret(key, 'segredo', 'dono:1');
  eq(await decryptSecret(key, enc, 'dono:1'), 'segredo');
  await rejects(decryptSecret(key, enc, 'dono:2'));
  await rejects(importMasterKey(btoa('curta')), /32 bytes/);
});
