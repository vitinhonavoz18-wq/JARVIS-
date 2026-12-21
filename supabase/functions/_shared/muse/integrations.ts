/**
 * Chaves de API salvas e integrações — REGRA INEGOCIÁVEL:
 * o Muse NUNCA recebe o valor de uma chave. Aqui só saem metadados (serviço, finalidade, escopos, validade,
 * último uso e se está ativa). Quem USA a chave é o servidor do Jarvis, por dentro (projectAction / runAutomation),
 * e só o resultado da chamada volta ao Muse.
 *
 * As consultas listam as colunas explicitamente: value_enc, token_hash e token_prefix nunca são selecionados.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ActionResult } from '../../../../src/core/connectors/types.ts';
import { ApiError, must } from './util.ts';
import type { ReadCtx, ReadResult } from './reads.ts';
import type { Plan, PlanCtx } from './write.ts';

type Row = Record<string, unknown>;

export interface IntegrationServices {
  projectAction(db: SupabaseClient, userId: string, projectId: string, capability: string, input: Record<string, unknown>, confirmed: boolean): Promise<ActionResult>;
  runAutomation(db: SupabaseClient, userId: string, req: { automationId: string; input: Record<string, unknown>; idempotencyKey: string }): Promise<{ ok: boolean; run?: Row; message: string }>;
}

const PURPOSE: Record<string, string> = {
  api_key: 'Chave da API do n8n (listar e gerenciar workflows)',
  events_secret: 'Segredo de assinatura dos eventos do n8n para o Jarvis',
  webhook_auth: 'Autenticação do webhook de uma automação',
  project_token: 'Token do conector de um projeto',
};

export async function savedKeys(c: ReadCtx): Promise<ReadResult> {
  const [tokens, secrets, conns, autos, projs] = await Promise.all([
    c.db.from('api_tokens').select('id,name,kind,scopes,expires_at,last_used_at,revoked_at,created_at').eq('user_id', c.userId).order('created_at', { ascending: false }),
    c.db.from('integration_secrets').select('id,owner_type,owner_id,name,created_at,updated_at').eq('user_id', c.userId).neq('owner_type', 'muse_key'),
    c.db.from('automation_connections').select('id,name,status,last_checked_at').eq('user_id', c.userId),
    c.db.from('automations').select('id,name,enabled,last_run_at').eq('user_id', c.userId),
    c.db.from('connected_projects').select('id,name,status,scopes,enabled,last_health_at').eq('user_id', c.userId),
  ]);
  const owners: Record<string, Row[]> = {
    automation_connection: must(conns, 'consultar conexões') as Row[], automation: must(autos, 'consultar automações') as Row[], connected_project: must(projs, 'consultar projetos') as Row[],
  };
  const items: Row[] = [];
  for (const t of must(tokens, 'consultar chaves') as Row[]) {
    const expired = t.expires_at ? new Date(t.expires_at as string) <= c.now : false;
    const status = t.revoked_at ? 'revoked' : expired ? 'expired' : 'active';
    items.push({
      id: t.id, service: t.kind === 'muse' ? 'Jarvis ↔ Muse' : 'Jarvis · atalhos de voz', purpose: t.name, kind: t.kind === 'muse' ? 'muse_key' : 'shortcut_key',
      scopes: t.scopes, status, active: status === 'active', valid_until: t.expires_at ?? null, last_used_at: t.last_used_at ?? null, configured_at: t.created_at, owner: null,
    });
  }
  for (const s of must(secrets, 'consultar segredos') as Row[]) {
    const owner = owners[s.owner_type as string]?.find((o) => o.id === s.owner_id);
    const ownerStatus = (owner?.status as string | undefined) ?? (owner ? (owner.enabled ? 'enabled' : 'disabled') : 'owner_missing');
    const bad = !owner || owner.enabled === false || ['unauthorized', 'misconfigured', 'down', 'disconnected'].includes(ownerStatus);
    items.push({
      id: s.id, service: owner?.name ?? 'integração removida', purpose: PURPOSE[s.name as string] ?? String(s.name), kind: s.name,
      scopes: s.owner_type === 'connected_project' ? ((owner?.scopes as string[]) ?? []) : [], status: bad ? 'attention' : 'configured', active: !bad,
      valid_until: null, validity: 'o Jarvis não conhece a validade desta chave (depende do serviço)', last_used_at: (owner?.last_checked_at ?? owner?.last_health_at ?? owner?.last_run_at ?? null),
      configured_at: s.created_at, rotated_at: s.updated_at, owner: { type: s.owner_type, id: s.owner_id, name: owner?.name ?? null, status: ownerStatus },
    });
  }
  return {
    data: items.map((i) => ({ ...i, secret_value: 'nunca exposto' })),
    meta: { count: items.length, policy: 'Somente metadados. O valor de qualquer chave é usado pelo servidor do Jarvis e nunca é devolvido.' },
  };
}

export async function connectedProjects(c: ReadCtx): Promise<ReadResult> {
  const rows = must(await c.db.from('connected_projects').select('id,name,template,connector_type,scopes,privacy_level,enabled,capabilities,status,status_detail,last_health_at').eq('user_id', c.userId).order('name'), 'consultar projetos conectados') as Row[];
  return { data: rows, meta: { count: rows.length, note: 'Para chamar uma capacidade use POST /v1/integrations/projects/{id}/actions/{capability}; o servidor usa o token do projeto por dentro.' } };
}

export async function automationsList(c: ReadCtx): Promise<ReadResult> {
  const rows = must(await c.db.from('automations').select('id,name,description,category,risk,requires_confirmation,mode,enabled,last_run_at,project_id').eq('user_id', c.userId).order('name'), 'consultar automações') as Row[];
  return { data: rows, meta: { count: rows.length } };
}

/* ------------------------------ uso das chaves pelo servidor ------------------------------ */
export async function projectCapability(db: SupabaseClient, userId: string, projectId: string, capability: string) {
  const p = must(await db.from('connected_projects').select('id,name,enabled,capabilities').eq('id', projectId).eq('user_id', userId).maybeSingle(), 'consultar projeto') as Row | null;
  if (!p) throw new ApiError(404, 'not_found', 'Projeto conectado não encontrado.');
  if (!p.enabled) throw new ApiError(409, 'project_disabled', 'O projeto está desativado no Jarvis.');
  const cap = ((p.capabilities as Row[]) ?? []).find((x) => x.id === capability);
  if (!cap) throw new ApiError(404, 'unknown_capability', `O projeto “${p.name}” não oferece a capacidade “${capability}”.`);
  return { project: p, cap, risk: String(cap.risk ?? 'sensitive') };
}

export const needsConfirmation = (risk: string) => ['sensitive', 'external', 'destructive'].includes(risk);

export async function projectActionPlan(pc: PlanCtx, svc: IntegrationServices, projectId: string, capability: string, input: Record<string, unknown>): Promise<Plan> {
  const { project, risk } = await projectCapability(pc.db, pc.userId, projectId, capability);
  const destructive = needsConfirmation(risk);
  return {
    action: 'integrations.project_action', summary: `Executar “${capability}” no projeto “${project.name}” (risco: ${risk})`, entityType: 'project_action', entityId: projectId,
    before: null, preview: { project: project.name, capability, risk, input }, destructive, undo: null,
    apply: async () => {
      // Exceções (rede etc.) sobem como resultado DESCONHECIDO; uma resposta de erro do projeto é falha definitiva.
      const r = await svc.projectAction(pc.db, pc.userId, projectId, capability, input, destructive);
      if (!r.ok) throw new ApiError(502, 'connector_error', r.error ?? 'O projeto recusou a ação.', { details: { source: r.source } });
      return { entityId: projectId, after: { data: r.data, source: r.source, fetched_at: r.fetchedAt } };
    },
  };
}

export async function automationRunPlan(pc: PlanCtx, svc: IntegrationServices, automationId: string, input: Record<string, unknown>): Promise<Plan> {
  const a = must(await pc.db.from('automations').select('id,name,enabled,risk,requires_confirmation').eq('id', automationId).eq('user_id', pc.userId).maybeSingle(), 'consultar automação') as Row | null;
  if (!a) throw new ApiError(404, 'not_found', 'Automação não encontrada.');
  if (!a.enabled) throw new ApiError(409, 'automation_disabled', 'A automação está desativada.');
  const destructive = Boolean(a.requires_confirmation) || needsConfirmation(String(a.risk));
  return {
    action: 'integrations.automation_run', summary: `Executar a automação “${a.name}” (risco: ${a.risk})`, entityType: 'automation', entityId: automationId, before: null,
    preview: { automation: a.name, risk: a.risk, input }, destructive, undo: null,
    apply: async () => {
      const r = await svc.runAutomation(pc.db, pc.userId, { automationId, input, idempotencyKey: `muse:${pc.idemKey}` });
      if (!r.ok) throw new ApiError(502, 'automation_error', r.message);
      const status = String(r.run?.status ?? 'requested');
      // “Aceito” não é “concluído”: o término chega depois (fila + evento assinado do n8n).
      return { entityId: automationId, after: { run_id: r.run?.id, status, finished: ['succeeded', 'failed', 'cancelled', 'timeout'].includes(status), note: 'Execução registrada. Acompanhe pelo status; aceito não significa concluído.' } };
    },
  };
}
