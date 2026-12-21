/** Utilitários da API do Muse: erros estruturados, hash, JSON canônico, ids determinísticos. */

export interface ErrorOpts {
  retryable?: boolean;
  details?: unknown;
  headers?: Record<string, string>;
  /** true quando NÃO se sabe se a operação chegou a ser aplicada (ex.: falha de rede com o banco). */
  outcomeUnknown?: boolean;
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly opts: ErrorOpts = {}) {
    super(message);
  }
}

export async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** JSON com chaves ordenadas: o mesmo conteúdo sempre gera o mesmo hash. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** UUID derivado (estilo v5) de partes: a mesma Idempotency-Key sempre gera o mesmo id, então refazer não duplica. */
export async function deterministicUuid(...parts: string[]): Promise<string> {
  const h = await sha256Hex(parts.join('\u0000'));
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${(8 + (parseInt(h[16], 16) & 3)).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: unknown): s is string => typeof s === 'string' && UUID_RE.test(s);

export interface DbErrorLike {
  code?: string | null;
  message?: string;
}

/**
 * Converte erro do banco em erro honesto. Regra de ouro: consulta com erro NUNCA vira lista vazia.
 * - com código SQLSTATE → o banco respondeu e a instrução não foi aplicada (falha definitiva);
 * - sem código (rede, timeout) → resultado DESCONHECIDO.
 */
export function dbFail(error: DbErrorLike, what: string): never {
  const code = error.code ?? '';
  if (!code) {
    throw new ApiError(503, 'upstream_unavailable', `Não foi possível falar com o banco de dados (${what}). O resultado é desconhecido.`, { retryable: true, outcomeUnknown: true });
  }
  if (code === '23505') throw new ApiError(409, 'conflict', `Registro duplicado (${what}).`);
  if (code === '23503') throw new ApiError(422, 'reference_not_found', `Referência inexistente (${what}).`);
  if (code === 'P0422' || code === 'P0001') throw new ApiError(422, 'business_rule', error.message ?? 'Regra de negócio violada.');
  if (['23514', '22P02', '22007', '22008', '22003', '23502', '22001'].includes(code)) throw new ApiError(422, 'invalid_value', `Valor inválido (${what}).`);
  if (code === '42501') throw new ApiError(500, 'permission_denied', `O servidor não tem permissão para ${what}.`);
  throw new ApiError(500, 'query_failed', `Falha na consulta (${what}).`, { retryable: true });
}

export function must<T>(res: { data: T | null; error: DbErrorLike | null }, what: string): T {
  if (res.error) dbFail(res.error, what);
  return res.data as T;
}

export function mustOk(res: { error: DbErrorLike | null }, what: string): void {
  if (res.error) dbFail(res.error, what);
}

export const round2 = (n: number) => Math.round(n * 100) / 100;
export const cents = (n: unknown) => Math.round(Number(n) * 100);
export const fromCents = (c: number) => c / 100;
