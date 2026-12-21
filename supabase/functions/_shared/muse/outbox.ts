/**
 * Jarvis → Muse: eventos por webhook assinado.
 *   Detecta (tarefa vencendo, dívida vencendo, alerta crítico) → fila `muse_outbox` (dedupe por correlation_id)
 *   → envio com HMAC + timestamp (anti-replay) → retry com backoff → “dead” depois do limite (com alerta).
 * Sem disparo em massa: teto de eventos por varredura e por dia, e o destino é SOMENTE a URL do Muse configurada
 * pelo Franklin (nunca mensagem para terceiros).
 *
 * Assinatura: X-Jarvis-Signature = "sha256=" + hex(HMAC-SHA256(segredo, `${timestamp}.${corpo}`)), igual ao contrato dos eventos.
 * O segredo é derivado da chave do Muse: hex(HMAC-SHA256(chave, "jarvis-muse-webhook-v1")) — o Muse já a possui no cofre.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { signPayload } from '../../../../src/core/integration/contract.ts';
import { UnsafeUrlError } from '../ssrf.ts';
import { sha256Hex } from './util.ts';

export const WEBHOOK_INFO = 'jarvis-muse-webhook-v1';
export const MAX_ATTEMPTS = 6;
const PER_SCAN_CAP = 20;
const PER_DAY_CAP = 100;

export async function deriveWebhookSecret(rawKey: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(rawKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(WEBHOOK_INFO));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface OutboxDeps {
  db: SupabaseClient;
  now: Date;
  /** Obtém o segredo do webhook de uma chave (decifra). */
  getWebhookSecret(userId: string, keyId: string): Promise<string | null>;
  /** fetch seguro (SSRF). Nos testes é trocado. */
  send(url: string, init: RequestInit): Promise<Response>;
  log?: (event: string, data: Record<string, unknown>) => void;
}

type Row = Record<string, unknown>;

interface Candidate { event_type: 'task.due' | 'debt.due' | 'alert.critical'; correlation_id: string; payload: Row }

export async function detectEvents(db: SupabaseClient, userId: string, now: Date, s: { notify_task_hours: number; notify_debt_days: number }): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const horizon = new Date(now.getTime() + s.notify_task_hours * 3600_000).toISOString();
  const tasks = await db.from('tasks').select('id,title,due_at,priority,project_id').eq('user_id', userId).is('deleted_at', null).in('status', ['todo', 'in_progress']).gte('due_at', now.toISOString()).lte('due_at', horizon).order('due_at').limit(PER_SCAN_CAP);
  if (tasks.error) throw new Error('falha ao varrer tarefas');
  for (const t of (tasks.data ?? []) as Row[]) {
    out.push({ event_type: 'task.due', correlation_id: `task.due:${t.id}:${t.due_at}`, payload: { task_id: t.id, title: t.title, due_at: t.due_at, priority: t.priority, project_id: t.project_id, hours_left: Math.max(0, Math.round((new Date(t.due_at as string).getTime() - now.getTime()) / 360_000) / 10) } });
  }
  const today = now.toISOString().slice(0, 10);
  const until = new Date(now.getTime() + s.notify_debt_days * 86_400_000).toISOString().slice(0, 10);
  const from = new Date(now.getTime() - 7 * 86_400_000).toISOString().slice(0, 10);
  const debts = await db.from('debts').select('id,creditor,original_amount,currency,due_date').eq('user_id', userId).eq('status', 'open').gte('due_date', from).lte('due_date', until).order('due_date').limit(PER_SCAN_CAP);
  if (debts.error) throw new Error('falha ao varrer dívidas');
  for (const d of (debts.data ?? []) as Row[]) {
    const pays = await db.from('debt_payments').select('amount').eq('user_id', userId).eq('debt_id', d.id as string);
    if (pays.error) throw new Error('falha ao varrer pagamentos');
    const paid = ((pays.data ?? []) as Row[]).reduce((a, p) => a + Math.round(Number(p.amount) * 100), 0);
    const balance = (Math.round(Number(d.original_amount) * 100) - paid) / 100;
    const overdue = (d.due_date as string) < today;
    out.push({
      event_type: 'debt.due', correlation_id: `debt.due:${d.id}:${d.due_date}${overdue ? ':overdue' : ''}`,
      payload: { debt_id: d.id, creditor: d.creditor, balance, currency: d.currency, due_date: d.due_date, overdue, days_left: Math.round((Date.parse(`${d.due_date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000) },
    });
  }
  const alerts = await db.from('alerts').select('id,title,body,source,created_at').eq('user_id', userId).eq('severity', 'critical').is('read_at', null).gte('created_at', new Date(now.getTime() - 48 * 3600_000).toISOString()).order('created_at', { ascending: false }).limit(PER_SCAN_CAP);
  if (alerts.error) throw new Error('falha ao varrer alertas');
  for (const a of (alerts.data ?? []) as Row[]) {
    out.push({ event_type: 'alert.critical', correlation_id: `alert.critical:${a.id}`, payload: { alert_id: a.id, title: a.title, message: String(a.body ?? '').slice(0, 500), source: a.source, created_at: a.created_at } });
  }
  return out;
}

/** Enfileira (sem duplicar) os eventos novos. Devolve quantos entraram na fila. */
export async function scanMuseEvents(deps: OutboxDeps): Promise<number> {
  const { db, now } = deps;
  const { data: sets, error } = await db.from('muse_settings').select('user_id,notify_task_hours,notify_debt_days').eq('webhook_enabled', true).not('webhook_url', 'is', null);
  if (error) throw new Error('falha ao ler configurações do Muse');
  let queued = 0;
  for (const s of (sets ?? []) as Row[]) {
    const userId = s.user_id as string;
    const today = await db.from('muse_outbox').select('id', { count: 'exact', head: true }).eq('user_id', userId).gte('created_at', `${now.toISOString().slice(0, 10)}T00:00:00Z`).in('event_type', ['task.due', 'debt.due', 'alert.critical']);
    if (today.error) throw new Error('falha ao contar eventos do dia');
    let room = Math.min(PER_SCAN_CAP, PER_DAY_CAP - (today.count ?? 0));
    if (room <= 0) {
      deps.log?.('muse_outbox_daily_cap', { user: userId });
      continue;
    }
    const cands = await detectEvents(db, userId, now, { notify_task_hours: s.notify_task_hours as number, notify_debt_days: s.notify_debt_days as number });
    for (const c of cands) {
      if (room <= 0) break;
      const r = await db.from('muse_outbox').upsert({ user_id: userId, event_type: c.event_type, correlation_id: c.correlation_id, payload: c.payload }, { onConflict: 'user_id,correlation_id', ignoreDuplicates: true }).select('id');
      if (r.error) throw new Error('falha ao enfileirar evento');
      if (r.data?.length) {
        queued++;
        room--;
      }
    }
  }
  return queued;
}

const backoffMs = (attempts: number) => Math.min(15, 2 ** Math.max(0, attempts - 1)) * 60_000; // 1, 2, 4, 8, 15 min

async function findSecret(deps: OutboxDeps, userId: string): Promise<string | null> {
  const { data } = await deps.db.from('api_tokens').select('id').eq('user_id', userId).eq('kind', 'muse').is('revoked_at', null).gt('expires_at', deps.now.toISOString()).order('created_at', { ascending: false });
  for (const k of (data ?? []) as Row[]) {
    const s = await deps.getWebhookSecret(userId, k.id as string).catch(() => null);
    if (s) return s;
  }
  return null;
}

/** Envia os eventos devidos. Cada tentativa recebe novo timestamp/assinatura; o event_id é sempre o mesmo (dedupe no Muse). */
export async function processMuseOutbox(deps: OutboxDeps): Promise<{ sent: number; retried: number; dead: number; cancelled: number }> {
  const { db, now } = deps;
  const stats = { sent: 0, retried: 0, dead: 0, cancelled: 0 };
  const { data: claimed, error } = await db.rpc('claim_muse_outbox', { p_limit: 25 });
  if (error) throw new Error('falha ao reivindicar a fila do Muse');
  for (const ev of (claimed ?? []) as Row[]) {
    const userId = ev.user_id as string;
    const settle = (patch: Row) => db.from('muse_outbox').update(patch).eq('id', ev.id as string).eq('user_id', userId);
    const kill = async (reason: string, status: 'dead' | 'cancelled') => {
      await settle({ status, last_error: reason.slice(0, 300) });
      stats[status === 'dead' ? 'dead' : 'cancelled']++;
      if (status === 'dead') await db.from('alerts').insert({ user_id: userId, severity: 'warning', title: 'O Muse não recebeu um aviso do Jarvis', body: `${ev.event_type}: ${reason}`.slice(0, 500), source: 'muse', link: '/configuracoes' });
    };
    const { data: s } = await db.from('muse_settings').select('webhook_url,webhook_enabled').eq('user_id', userId).maybeSingle();
    if (!s?.webhook_enabled || !s.webhook_url) {
      await kill('webhook do Muse desativado ou sem URL', 'cancelled');
      continue;
    }
    const secret = await findSecret(deps, userId);
    const attempts = ev.attempts as number;
    if (!secret) {
      if (attempts >= MAX_ATTEMPTS) await kill('nenhuma chave ativa do Muse para assinar o envio', 'dead');
      else {
        await settle({ status: 'queued', last_error: 'nenhuma chave ativa do Muse para assinar o envio', next_attempt_at: new Date(now.getTime() + backoffMs(attempts)).toISOString() });
        stats.retried++;
      }
      continue;
    }
    const body = JSON.stringify({
      schema_version: '1.0', event_id: ev.id, correlation_id: ev.correlation_id, event_type: ev.event_type, source: 'jarvis',
      occurred_at: ev.created_at, attempt: attempts, data: ev.payload,
    });
    const ts = String(Math.floor(now.getTime() / 1000));
    const headers = {
      'Content-Type': 'application/json', 'X-Jarvis-Event': String(ev.event_type), 'X-Jarvis-Event-Id': String(ev.id), 'X-Jarvis-Correlation-Id': String(ev.correlation_id),
      'X-Jarvis-Timestamp': ts, 'X-Jarvis-Signature': await signPayload(secret, ts, body), 'X-Jarvis-Delivery-Attempt': String(attempts),
    };
    let res: Response | null = null;
    let err = '';
    try {
      res = await deps.send(s.webhook_url as string, { method: 'POST', headers, body, signal: AbortSignal.timeout(10_000) });
    } catch (e) {
      if (e instanceof UnsafeUrlError) {
        await kill(e.message, 'dead');
        continue;
      }
      err = e instanceof Error ? e.message.slice(0, 150) : 'erro de rede';
    }
    if (res) await res.body?.cancel().catch(() => {});
    if (res && res.status >= 200 && res.status < 300) {
      await settle({ status: 'sent', sent_at: now.toISOString(), last_error: null, last_http_status: res.status });
      stats.sent++;
      continue;
    }
    const retryable = !res || res.status === 408 || res.status === 429 || res.status >= 500 || (res.status >= 300 && res.status < 400 && false);
    err = err || `Muse respondeu ${res!.status}`;
    if (!retryable) await kill(`${err} (recusa definitiva; confira a URL e a chave)`, 'dead');
    else if (attempts >= MAX_ATTEMPTS) await kill(`${err} (após ${attempts} tentativas)`, 'dead');
    else {
      await settle({ status: 'queued', last_error: err, last_http_status: res?.status ?? null, next_attempt_at: new Date(now.getTime() + backoffMs(attempts)).toISOString() });
      stats.retried++;
    }
  }
  return stats;
}

/** Evento de teste (botão “Testar conexão” no app): entra na fila com correlation único. */
export async function enqueueTestPing(db: SupabaseClient, userId: string, now: Date) {
  const correlation = `test.ping:${await sha256Hex(`${userId}:${now.getTime()}`)}`.slice(0, 64);
  const r = await db.from('muse_outbox').insert({ user_id: userId, event_type: 'test.ping', correlation_id: correlation, payload: { message: 'Teste de conexão do Jarvis' } }).select('id').single();
  if (r.error) throw new Error('falha ao enfileirar o teste');
  return r.data.id as string;
}
