/**
 * Autenticação da API do Muse.
 * - Chave própria (jmu_…) comparada pelo HASH; o banco nunca guarda nem devolve a chave.
 * - Escopos jarvis:read / jarvis:write, validade, revogação imediata (consulta a cada pedido) e último uso.
 * - Allowlist de UM usuário no servidor (MUSE_ALLOWED_USER_ID ou o dono registrado no banco). Sem ela, tudo é recusado.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { ApiError, isUuid, sha256Hex } from './util.ts';

export type Scope = 'jarvis:read' | 'jarvis:write';
export const KEY_PREFIX = 'jmu_';
const KEY_RE = /^jmu_[A-Za-z0-9_-]{40,80}$/;

export interface MuseEnv {
  allowedUserId: string | undefined;
  rateReadPerMin: number;
  rateWritePerMin: number;
}

export interface MuseAuth {
  userId: string;
  keyId: string;
  scopes: Scope[];
  expiresAt: string | null;
}

export function envFrom(get: (k: string) => string | undefined): MuseEnv {
  const n = (k: string, d: number) => {
    const v = Number(get(k));
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : d;
  };
  return { allowedUserId: get('MUSE_ALLOWED_USER_ID')?.trim().toLowerCase(), rateReadPerMin: n('MUSE_RATE_READ_PER_MIN', 120), rateWritePerMin: n('MUSE_RATE_WRITE_PER_MIN', 30) };
}

/** Conta autorizada: a variável do servidor, se existir; senão, o dono registrado no banco. Nada configurado = undefined (tudo recusado). */
export async function resolveOwner(db: SupabaseClient, envValue: string | undefined): Promise<string | undefined> {
  const fixed = envValue?.trim().toLowerCase();
  if (fixed) return fixed;
  const { data, error } = await db.rpc('muse_owner_id');
  if (error) throw new ApiError(503, 'dependency_unavailable', 'Não foi possível verificar a conta autorizada. Tente novamente.', { retryable: true });
  return typeof data === 'string' ? data.toLowerCase() : undefined;
}

export async function authenticate(req: Request, db: SupabaseClient, env: MuseEnv): Promise<MuseAuth> {
  const allowed = await resolveOwner(db, env.allowedUserId);
  if (!isUuid(allowed)) {
    throw new ApiError(503, 'not_configured', 'Integração desativada: o servidor não tem o usuário autorizado configurado.');
  }
  // A chave nunca pode viajar na URL (iria parar em logs de proxy).
  const url = new URL(req.url);
  for (const p of ['key', 'api_key', 'apikey', 'token', 'access_token', 'authorization']) {
    if (url.searchParams.has(p)) throw new ApiError(400, 'key_in_url_rejected', 'Envie a chave somente no cabeçalho Authorization: Bearer.');
  }
  const header = req.headers.get('authorization') ?? '';
  const m = /^Bearer\s+(\S+)$/i.exec(header);
  if (!m || !KEY_RE.test(m[1])) throw new ApiError(401, 'invalid_key', 'Chave ausente ou inválida.', { headers: { 'WWW-Authenticate': 'Bearer' } });
  const { data, error } = await db.rpc('use_muse_key', { p_hash: await sha256Hex(m[1]) });
  if (error) throw new ApiError(503, 'auth_unavailable', 'Não foi possível validar a chave agora.', { retryable: true });
  const r = (data ?? {}) as { status?: string; user_id?: string; key_id?: string; scopes?: string[]; expires_at?: string | null };
  if (r.status === 'revoked') throw new ApiError(401, 'key_revoked', 'Esta chave foi revogada.');
  if (r.status === 'expired') throw new ApiError(401, 'key_expired', 'Esta chave expirou. Gere outra no Jarvis.');
  if (r.status !== 'ok' || !r.user_id || !r.key_id) throw new ApiError(401, 'invalid_key', 'Chave ausente ou inválida.', { headers: { 'WWW-Authenticate': 'Bearer' } });
  // Allowlist de um único usuário: mesmo uma chave válida de outra conta é recusada.
  if (r.user_id.toLowerCase() !== allowed) throw new ApiError(403, 'forbidden', 'Esta conta não está autorizada a usar a integração.');
  const scopes = (r.scopes ?? []).filter((s): s is Scope => s === 'jarvis:read' || s === 'jarvis:write');
  return { userId: r.user_id, keyId: r.key_id, scopes, expiresAt: r.expires_at ?? null };
}

export function requireScope(auth: MuseAuth, scope: Scope): void {
  if (!auth.scopes.includes(scope)) throw new ApiError(403, 'insufficient_scope', `Esta chave não tem o escopo ${scope}.`, { details: { required: scope, granted: auth.scopes } });
}

export interface RateInfo {
  limit: number;
  remaining: number;
}

/** Limite por chave (janela de 60 s no banco). Se o contador falhar, recusa (nunca libera sem controle). */
export async function rateLimit(db: SupabaseClient, auth: MuseAuth, bucket: 'read' | 'write', env: MuseEnv): Promise<RateInfo> {
  const limit = bucket === 'read' ? env.rateReadPerMin : env.rateWritePerMin;
  const { data, error } = await db.rpc('muse_rate_hit', { p_key: auth.keyId, p_bucket: bucket, p_limit: limit, p_window: 60 });
  if (error || !data) throw new ApiError(503, 'rate_limiter_unavailable', 'Não foi possível verificar o limite de uso agora.', { retryable: true });
  const r = data as { allowed: boolean; remaining: number; retry_after: number };
  if (!r.allowed) throw new ApiError(429, 'rate_limited', `Limite de ${limit} pedidos por minuto (${bucket}) atingido.`, { retryable: true, headers: { 'Retry-After': String(r.retry_after) }, details: { retry_after_seconds: r.retry_after } });
  return { limit, remaining: r.remaining };
}
