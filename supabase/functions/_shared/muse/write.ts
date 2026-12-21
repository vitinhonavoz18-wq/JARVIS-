/**
 * Motor de escritas do Muse. Toda escrita passa por aqui, nesta ordem:
 *   validar → dry_run (só mostra) → Idempotency-Key → (se destrutiva) confirmação de uso único → auditoria
 *   → aplicar → registrar resposta.
 * Princípios:
 *   • retry nunca duplica: ids de criação são derivados da Idempotency-Key e atualizações são “definir valor”;
 *   • resultado desconhecido volta como DESCONHECIDO (503 outcome_unknown), nunca como “nada foi feito”;
 *   • exclusão e alteração em massa só executam com confirmação aprovada, presa à ação e ao conteúdo.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MuseAuth } from './auth.ts';
import { ApiError, canonicalJson, deterministicUuid, isUuid, must, mustOk, sha256Hex } from './util.ts';

export type UndoOp =
  | { op: 'update'; table: string; id: string; set: Record<string, unknown> }
  | { op: 'delete'; table: string; id: string };

const UNDO_TABLES = new Set(['tasks', 'calendar_events', 'notes', 'reminders', 'expenses', 'debts', 'debt_payments', 'goals', 'projects', 'project_updates', 'user_memories']);

export interface PlanCtx {
  db: SupabaseClient;
  userId: string;
  now: Date;
  idemKey: string | null;
  dryRun: boolean;
  /** Id determinístico para uma entidade criada por esta chamada. */
  id(name: string): Promise<string>;
}

export interface ApplyResult {
  entityId: string | null;
  after: unknown;
  warnings?: string[];
}

export interface Plan {
  action: string;
  summary: string;
  entityType: string;
  entityId: string | null;
  before: unknown;
  preview: unknown;
  /** Exclusão ou alteração em massa: exige confirmação aprovada. */
  destructive: boolean;
  undo: UndoOp[] | null;
  apply(): Promise<ApplyResult>;
}

export interface WriteRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
  dryRun: boolean;
  idemKey: string | null;
  confirmationId: string | null;
}

export interface WriteDeps {
  db: SupabaseClient;
  auth: MuseAuth;
  now: Date;
  requestId: string;
}

export interface WriteOutcome {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

export const IDEM_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const CONFIRMATION_TTL_MS = 10 * 60_000;

export async function getSettings(db: SupabaseClient, userId: string) {
  const { data, error } = await db.from('muse_settings').select('webhook_url,webhook_enabled,confirm_mode,notify_task_hours,notify_debt_days').eq('user_id', userId).maybeSingle();
  if (error) throw new ApiError(500, 'query_failed', 'Falha ao ler as configurações do Muse.', { retryable: true });
  return (data ?? { webhook_url: null, webhook_enabled: false, confirm_mode: 'app', notify_task_hours: 24, notify_debt_days: 3 }) as {
    webhook_url: string | null; webhook_enabled: boolean; confirm_mode: 'app' | 'relay'; notify_task_hours: number; notify_debt_days: number;
  };
}

async function releaseIdem(db: SupabaseClient, userId: string, idemKey: string) {
  await db.from('muse_idempotency').delete().eq('user_id', userId).eq('idem_key', idemKey).eq('status', 'in_progress');
}

export async function ensureConfirmation(d: WriteDeps, plan: Pick<Plan, 'action' | 'summary'>, hash: string) {
  const { db, auth, now } = d;
  const found = await db.from('muse_confirmations').select('id,status,expires_at,summary').eq('user_id', auth.userId).eq('action', plan.action).eq('content_hash', hash)
    .in('status', ['pending', 'approved']).gt('expires_at', now.toISOString()).order('created_at', { ascending: false }).limit(1);
  if (found.error) throw new ApiError(500, 'query_failed', 'Falha ao consultar confirmações.', { retryable: true });
  if (found.data?.length) return found.data[0] as { id: string; status: string; expires_at: string; summary: string };
  const ins = await db.from('muse_confirmations').insert({
    user_id: auth.userId, key_id: auth.keyId, action: plan.action, content_hash: hash, summary: plan.summary.slice(0, 500),
    expires_at: new Date(now.getTime() + CONFIRMATION_TTL_MS).toISOString(),
  }).select('id,status,expires_at,summary').single();
  return must(ins, 'registrar a confirmação') as { id: string; status: string; expires_at: string; summary: string };
}

function confirmationInfo(c: { id: string; status: string; expires_at: string; summary: string }, mode: string) {
  return {
    id: c.id, status: c.status, expires_at: c.expires_at, summary: c.summary,
    how_to_approve: mode === 'app'
      ? 'O Franklin precisa aprovar no aplicativo Jarvis (Configurações → Muse → Confirmações pendentes). Depois repita a mesma chamada com o cabeçalho X-Confirmation-Id.'
      : 'Peça a confirmação ao Franklin e envie a frase dele em POST /v1/confirmations/{id}/relay-approve. Depois repita a mesma chamada com o cabeçalho X-Confirmation-Id.',
  };
}

async function consumeConfirmation(d: WriteDeps, plan: Plan, hash: string, confirmationId: string | null): Promise<string> {
  const settings = await getSettings(d.db, d.auth.userId);
  if (!confirmationId) {
    const c = await ensureConfirmation(d, plan, hash);
    throw new ApiError(409, 'confirmation_required', 'Esta ação exige confirmação explícita do Franklin. Nada foi feito.', { details: { confirmation: confirmationInfo(c, settings.confirm_mode) } });
  }
  if (!isUuid(confirmationId)) throw new ApiError(400, 'invalid_confirmation_id', 'X-Confirmation-Id inválido.');
  const { data, error } = await d.db.rpc('muse_consume_confirmation', { p_id: confirmationId, p_user: d.auth.userId, p_action: plan.action, p_hash: hash });
  if (error) throw new ApiError(503, 'upstream_unavailable', 'Não foi possível verificar a confirmação. Nada foi feito.', { retryable: true });
  const r = (data ?? {}) as { ok?: boolean; reason?: string };
  if (r.ok) return confirmationId;
  const msg: Record<string, [number, string, string]> = {
    not_found: [404, 'confirmation_not_found', 'Confirmação não encontrada.'],
    mismatch: [403, 'confirmation_mismatch', 'Esta confirmação foi dada para outra ação ou outro conteúdo.'],
    already_used: [409, 'confirmation_already_used', 'Esta confirmação já foi usada (vale uma vez só). Solicite uma nova.'],
    rejected: [403, 'confirmation_rejected', 'O Franklin recusou esta ação.'],
    expired: [410, 'confirmation_expired', 'A confirmação expirou. Solicite uma nova.'],
    not_approved: [409, 'confirmation_pending', 'Ainda aguardando a aprovação do Franklin. Nada foi feito.'],
  };
  const [status, code, message] = msg[r.reason ?? ''] ?? [403, 'confirmation_invalid', 'Confirmação inválida.'];
  const details = code === 'confirmation_pending' ? { confirmation: confirmationInfo((await ensureConfirmation(d, plan, hash)), settings.confirm_mode) } : undefined;
  throw new ApiError(status, code, message, { retryable: code === 'confirmation_pending', details });
}

/** Aprovação “por repasse”: só vale se o Franklin escolheu esse modo no app; a frase dele fica registrada. */
export async function relayApprove(d: WriteDeps, id: string, statement: string) {
  const settings = await getSettings(d.db, d.auth.userId);
  if (settings.confirm_mode !== 'relay') {
    throw new ApiError(403, 'relay_not_allowed', 'O Franklin configurou que as confirmações só podem ser aprovadas no aplicativo Jarvis.');
  }
  const res = await d.db.from('muse_confirmations').update({ status: 'approved', approved_via: 'relay', approved_at: d.now.toISOString(), user_statement: statement.slice(0, 300) })
    .eq('id', id).eq('user_id', d.auth.userId).eq('status', 'pending').gt('expires_at', d.now.toISOString()).select('id,status,expires_at,summary').maybeSingle();
  const row = must(res, 'aprovar a confirmação');
  if (!row) throw new ApiError(409, 'confirmation_not_pending', 'Confirmação inexistente, expirada ou já decidida.');
  return row;
}

export async function executeUndo(db: SupabaseClient, userId: string, ops: UndoOp[]) {
  for (const op of ops) {
    if (!UNDO_TABLES.has(op.table)) throw new ApiError(500, 'undo_invalid', 'Registro de desfazer inválido.');
    if (op.op === 'update') mustOk(await db.from(op.table).update(op.set).eq('id', op.id).eq('user_id', userId), 'desfazer');
    else mustOk(await db.from(op.table).delete().eq('id', op.id).eq('user_id', userId), 'desfazer');
  }
}

const partialUnknown = (auditId: string, idemKey: string | null) =>
  new ApiError(503, 'outcome_unknown', 'Não foi possível confirmar se a ação foi aplicada. O resultado é DESCONHECIDO — não assuma que nada foi feito.', {
    retryable: true,
    outcomeUnknown: true,
    details: { audit_id: auditId, idempotency_key: idemKey, what_to_do: 'Repita exatamente a mesma chamada com a mesma Idempotency-Key: repetir é seguro e não duplica.' },
  });

export async function runWrite(d: WriteDeps, r: WriteRequest, build: (pc: PlanCtx) => Promise<Plan>): Promise<WriteOutcome> {
  const { db, auth, now } = d;
  const pc: PlanCtx = { db, userId: auth.userId, now, idemKey: r.idemKey, dryRun: r.dryRun, id: (name) => deterministicUuid(auth.userId, r.idemKey ?? 'dry-run', name) };

  if (r.dryRun) {
    const plan = await build(pc);
    return {
      status: 200,
      body: {
        ok: true, dry_run: true, applied: false, action: plan.action, summary: plan.summary, entity: { type: plan.entityType, id: plan.entityId },
        before: plan.before, preview: plan.preview, requires_confirmation: plan.destructive, reversible: plan.undo !== null,
        note: 'Simulação: nada foi alterado.',
      },
    };
  }

  if (!r.idemKey || !IDEM_RE.test(r.idemKey)) {
    throw new ApiError(400, 'idempotency_key_required', 'Toda escrita exige o cabeçalho Idempotency-Key (8 a 128 caracteres: letras, números, . _ : -).');
  }
  const hash = await sha256Hex(canonicalJson({ m: r.method, p: r.path, b: r.body }));
  const begin = await db.rpc('muse_idem_begin', { p_user: auth.userId, p_key: auth.keyId, p_idem: r.idemKey, p_hash: hash, p_stale: 60 });
  if (begin.error) throw new ApiError(503, 'upstream_unavailable', 'Não foi possível registrar a chave de idempotência. Nada foi feito.', { retryable: true });
  const st = (begin.data ?? {}) as { state?: string; response_status?: number; response?: Record<string, unknown>; retry_after?: number; confirmation_id?: string | null };
  if (st.state === 'replay') {
    return { status: st.response_status ?? 200, body: { ...(st.response ?? {}), replayed: true }, headers: { 'Idempotent-Replayed': 'true' } };
  }
  if (st.state === 'hash_mismatch') {
    throw new ApiError(422, 'idempotency_key_reused', 'Esta Idempotency-Key já foi usada com um conteúdo diferente. Use uma chave nova para uma ação nova.');
  }
  if (st.state === 'in_progress') {
    throw new ApiError(409, 'request_in_progress', 'Outra tentativa com esta Idempotency-Key ainda está em andamento.', { retryable: true, headers: { 'Retry-After': String(st.retry_after ?? 5) } });
  }
  if (st.state !== 'new' && st.state !== 'takeover') throw new ApiError(500, 'idempotency_error', 'Estado de idempotência inesperado.');

  const idemKey = r.idemKey;
  let plan: Plan;
  let confirmationId: string | null = null;
  try {
    plan = await build(pc);
    if (plan.destructive) {
      // Retomada de uma tentativa que já consumiu a confirmação: não exige outra.
      confirmationId = st.state === 'takeover' && st.confirmation_id ? st.confirmation_id : await consumeConfirmation(d, plan, hash, r.confirmationId);
      if (confirmationId) await db.from('muse_idempotency').update({ confirmation_id: confirmationId }).eq('user_id', auth.userId).eq('idem_key', idemKey);
    }
  } catch (e) {
    // Falha ANTES de qualquer alteração: libera a chave para o Muse corrigir e tentar de novo.
    if (!(e instanceof ApiError && e.opts.outcomeUnknown)) await releaseIdem(db, auth.userId, idemKey).catch(() => {});
    throw e;
  }

  const auditId = await deterministicUuid(auth.userId, idemKey, 'audit');
  const auditRow = {
    id: auditId, user_id: auth.userId, key_id: auth.keyId, origin: 'muse', action: plan.action, entity_type: plan.entityType, entity_id: plan.entityId,
    idem_key: idemKey, summary: plan.summary.slice(0, 500), status: 'pending', before: { rows: plan.before ?? null, undo: plan.undo }, reversible: plan.undo !== null,
    confirmation_id: confirmationId,
  };
  // ignoreDuplicates: numa retomada o registro original (com o “antes” correto, usado no desfazer) é preservado.
  const aud = await db.from('muse_audit').upsert(auditRow, { onConflict: 'id', ignoreDuplicates: true });
  if (aud.error) {
    if (!aud.error.code) throw partialUnknown(auditId, idemKey);
    await releaseIdem(db, auth.userId, idemKey).catch(() => {});
    throw new ApiError(500, 'audit_failed', 'Não foi possível registrar a auditoria; a ação NÃO foi executada.', { retryable: true });
  }

  let result: ApplyResult;
  try {
    result = await plan.apply();
  } catch (e) {
    if (e instanceof ApiError && !e.opts.outcomeUnknown) {
      await db.from('muse_audit').update({ status: 'failed', error: e.message.slice(0, 300) }).eq('id', auditId).eq('user_id', auth.userId);
      await releaseIdem(db, auth.userId, idemKey).catch(() => {});
      throw e;
    }
    // Desconhecido: a auditoria permanece “pending” e a chave de idempotência em andamento (refazer é seguro).
    throw partialUnknown(auditId, idemKey);
  }

  const body: Record<string, unknown> = {
    ok: true, dry_run: false, applied: true, action: plan.action, summary: plan.summary, entity: { type: plan.entityType, id: result.entityId ?? plan.entityId },
    result: result.after, audit_id: auditId, reversible: plan.undo !== null, request_id: d.requestId, ...(result.warnings?.length ? { warnings: result.warnings } : {}),
  };
  // Registro best-effort: se falhar, o servidor ainda refaz com segurança (ids determinísticos) numa nova tentativa.
  await db.from('muse_audit').update({ status: 'applied', after: result.after ?? null }).eq('id', auditId).eq('user_id', auth.userId).then(() => {}, () => {});
  await db.from('muse_idempotency').update({ status: 'done', response_status: 201, response: body, completed_at: now.toISOString() })
    .eq('user_id', auth.userId).eq('idem_key', idemKey).then(() => {}, () => {});
  return { status: 201, body };
}

/** Desfaz uma ação auditada (usado pelo Muse com confirmação e pelo app do Franklin direto). */
export async function undoAudit(db: SupabaseClient, userId: string, auditId: string, now: Date) {
  const { data, error } = await db.from('muse_audit').select('id,status,reversible,before,summary').eq('id', auditId).eq('user_id', userId).maybeSingle();
  if (error) throw new ApiError(500, 'query_failed', 'Falha ao consultar a auditoria.', { retryable: true });
  if (!data) throw new ApiError(404, 'not_found', 'Registro de auditoria não encontrado.');
  const undo = (data.before as { undo?: UndoOp[] | null } | null)?.undo ?? null;
  if (data.status !== 'applied') throw new ApiError(409, 'not_undoable', data.status === 'undone' ? 'Esta ação já foi desfeita.' : `Só ações concluídas podem ser desfeitas (estado: ${data.status}).`);
  if (!data.reversible || !undo?.length) throw new ApiError(409, 'not_reversible', 'Esta ação não pode ser desfeita automaticamente.');
  await executeUndo(db, userId, undo);
  mustOk(await db.from('muse_audit').update({ status: 'undone', undone_at: now.toISOString() }).eq('id', auditId).eq('user_id', userId), 'registrar o desfazer');
  return { id: auditId, summary: data.summary as string };
}
