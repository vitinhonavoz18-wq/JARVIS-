/**
 * Administração das chaves do Muse — chamada SOMENTE pelo app do Franklin (JWT + allowlist), nunca pela API do Muse.
 * A chave é gerada aqui, mostrada UMA vez ao Franklin (para colar no cofre seguro do Muse) e só o hash é guardado.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { randomSecret } from '../../../../src/core/integration/crypto.ts';
import { KEY_PREFIX, type Scope } from './auth.ts';
import { deriveWebhookSecret } from './outbox.ts';
import { ApiError, mustOk, sha256Hex } from './util.ts';
import { assertSafeUrl, UnsafeUrlError } from '../ssrf.ts';

export interface SecretStore {
  put(userId: string, keyId: string, secret: string): Promise<void>;
}

export interface CreateKeyInput {
  name: string;
  scopes: Scope[];
  days: number;
}

export async function createMuseKey(db: SupabaseClient, store: SecretStore, userId: string, input: CreateKeyInput, now: Date) {
  const name = input.name.trim();
  if (!name || name.length > 60) throw new ApiError(400, 'invalid_request', 'Nome da chave: 1 a 60 caracteres.');
  if (!input.scopes.length || !input.scopes.every((s) => s === 'jarvis:read' || s === 'jarvis:write')) throw new ApiError(400, 'invalid_request', 'Escopos válidos: jarvis:read e/ou jarvis:write.');
  if (!Number.isInteger(input.days) || input.days < 1 || input.days > 365) throw new ApiError(400, 'invalid_request', 'A validade deve ser de 1 a 365 dias.');
  const key = `${KEY_PREFIX}${randomSecret(32)}`;
  const expires = new Date(now.getTime() + input.days * 86_400_000).toISOString();
  const ins = await db.from('api_tokens').insert({
    user_id: userId, name, token_hash: await sha256Hex(key), token_prefix: key.slice(0, 8), kind: 'muse', scopes: [...new Set(input.scopes)], expires_at: expires,
  }).select('id').single();
  if (ins.error) {
    if (/limite de \d+ chaves/.test(ins.error.message ?? '')) throw new ApiError(409, 'key_limit', 'Limite de chaves ativas do Muse atingido. Revogue uma antes de criar outra.');
    throw new ApiError(500, 'query_failed', 'Não foi possível criar a chave.');
  }
  // Segredo do webhook (Jarvis → Muse), derivado da chave: o Muse recalcula a partir da chave que já guarda.
  try {
    await store.put(userId, ins.data.id as string, await deriveWebhookSecret(key));
  } catch {
    // Sem o segredo cifrado a chave não serve: desfaz para não deixar uma chave ativa que ninguém viu.
    mustOk(await db.from('api_tokens').delete().eq('id', ins.data.id as string).eq('user_id', userId), 'desfazer a criação da chave');
    throw new ApiError(503, 'encryption_unavailable', 'A proteção de segredos do servidor não está configurada (INTEGRATIONS_ENCRYPTION_KEY). Nenhuma chave foi criada.');
  }
  return { id: ins.data.id as string, key, expires_at: expires, scopes: [...new Set(input.scopes)], name, warning: 'Esta é a única vez que a chave aparece. Cole-a agora no cofre seguro do Muse.' };
}

export async function revokeMuseKey(db: SupabaseClient, userId: string, keyId: string, now: Date) {
  const r = await db.from('api_tokens').update({ revoked_at: now.toISOString() }).eq('id', keyId).eq('user_id', userId).eq('kind', 'muse').is('revoked_at', null).select('id');
  if (r.error) throw new ApiError(500, 'query_failed', 'Não foi possível revogar a chave.');
  if (!r.data?.length) throw new ApiError(404, 'not_found', 'Chave não encontrada ou já revogada.');
  mustOk(await db.from('integration_secrets').delete().eq('user_id', userId).eq('owner_type', 'muse_key').eq('owner_id', keyId), 'remover o segredo do webhook');
}

export interface SettingsInput {
  webhook_url?: string | null;
  webhook_enabled?: boolean;
  confirm_mode?: 'app' | 'relay';
  notify_task_hours?: number;
  notify_debt_days?: number;
}

export async function saveMuseSettings(db: SupabaseClient, userId: string, input: SettingsInput) {
  const row: Record<string, unknown> = { user_id: userId };
  if (input.webhook_url !== undefined) {
    if (input.webhook_url === null || input.webhook_url === '') row.webhook_url = null;
    else {
      try {
        row.webhook_url = assertSafeUrl(input.webhook_url).toString();
      } catch (e) {
        throw new ApiError(422, 'unsafe_url', e instanceof UnsafeUrlError ? e.message : 'URL inválida.');
      }
    }
  }
  for (const k of ['webhook_enabled', 'confirm_mode', 'notify_task_hours', 'notify_debt_days'] as const) if (input[k] !== undefined) row[k] = input[k];
  if (row.webhook_enabled === true && !(row.webhook_url ?? (await db.from('muse_settings').select('webhook_url').eq('user_id', userId).maybeSingle()).data?.webhook_url)) {
    throw new ApiError(422, 'invalid_request', 'Informe a URL do webhook do Muse antes de ativar o envio.');
  }
  const r = await db.from('muse_settings').upsert(row, { onConflict: 'user_id' }).select('webhook_url,webhook_enabled,confirm_mode,notify_task_hours,notify_debt_days').single();
  if (r.error) throw new ApiError(422, 'invalid_value', 'Configuração inválida.');
  return r.data;
}
