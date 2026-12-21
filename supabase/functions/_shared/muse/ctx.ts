/** Contexto do agente do Jarvis para reaproveitar a lógica já existente (briefing, radar, busca, concluir tarefa). */
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseRepo } from '../../../../src/core/data/supabaseRepo.ts';
import type { ToolContext } from '../../../../src/core/agent/tools.ts';
import { ApiError } from './util.ts';

export async function makeToolContext(db: SupabaseClient, userId: string, now: Date): Promise<ToolContext> {
  const repo = new SupabaseRepo(db, userId);
  let prefs;
  try {
    prefs = (await repo.table('user_preferences').list({ limit: 1 }))[0];
  } catch {
    throw new ApiError(503, 'upstream_unavailable', 'Não foi possível ler as preferências do usuário.', { retryable: true });
  }
  const tz = prefs?.timezone ?? 'America/Bahia';
  return {
    repo, now, tz, source: 'ai', services: null,
    prefs: {
      display_name: prefs?.display_name ?? 'Franklin', assistant_name: prefs?.assistant_name ?? 'JARVIS',
      default_reminder_minutes: prefs?.default_reminder_minutes ?? 15, memory_enabled: prefs?.memory_enabled ?? true,
      memory_categories: prefs?.memory_categories ?? [], timezone: tz,
    },
  };
}
