/**
 * Delegação Jarvis → Muse. O pedido nasce no app do dono; o Muse recebe pelo webhook (ou consulta /v1/jobs),
 * informa andamento e devolve o resultado. As transições, os tetos e o histórico são garantidos no banco
 * (migration 20261223000007). O Muse não cria tarefas por aqui: isso impede laços entre os agentes.
 */
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ApiError, must } from './util.ts';
import type { Plan, PlanCtx } from './write.ts';

type Row = Record<string, unknown>;
const COLS = 'id,title,status,attempt,progress,message,result,deadline_at,finished_at,created_at,updated_at';
const TERMINAL = ['succeeded', 'failed', 'cancelled', 'expired'];

export const JobStatusBody = z.strictObject({
  attempt: z.number().int().min(1).max(5).describe('Número da tentativa recebido com a tarefa. Resposta de tentativa antiga é recusada.'),
  status: z.enum(['running', 'waiting_approval', 'succeeded', 'failed']),
  progress: z.number().int().min(0).max(100).optional(),
  message: z.string().trim().min(1).max(1000).optional(),
  result: z.string().trim().min(1).max(20_000).optional(),
}).superRefine((b, ctx) => {
  if (b.status === 'succeeded' && !b.result) ctx.addIssue({ code: 'custom', path: ['result'], message: 'informe o resultado ao concluir' });
  if (b.status !== 'succeeded' && b.result) ctx.addIssue({ code: 'custom', path: ['result'], message: 'result só é aceito com status succeeded' });
  if ((b.status === 'waiting_approval' || b.status === 'failed') && !b.message) ctx.addIssue({ code: 'custom', path: ['message'], message: 'explique em message o que precisa de aprovação ou o que falhou' });
});

const LABEL: Record<string, string> = { running: 'em andamento', waiting_approval: 'aguardando sua aprovação', succeeded: 'concluída', failed: 'não concluída' };

async function read(db: SupabaseClient, userId: string, id: string): Promise<Row> {
  const job = must(await db.from('muse_jobs').select(COLS).eq('id', id).eq('user_id', userId).maybeSingle(), 'consultar tarefa delegada') as Row | null;
  if (!job) throw new ApiError(404, 'not_found', 'Tarefa delegada não encontrada.');
  return job;
}

export async function jobStatusPlan(pc: PlanCtx, body: Row, id: string): Promise<Plan> {
  const job = await read(pc.db, pc.userId, id);
  if (body.attempt !== job.attempt) throw new ApiError(409, 'stale_attempt', `Esta resposta é da tentativa ${body.attempt}, mas a tarefa está na tentativa ${job.attempt}.`);
  // Repetição de um retorno final cujo resultado ficou desconhecido: já aplicado, nada a refazer.
  const already = TERMINAL.includes(job.status as string) && job.status === body.status && (job.result ?? null) === (body.result ?? null) && (job.message ?? null) === (body.message ?? job.message ?? null);
  if (!already && TERMINAL.includes(job.status as string)) throw new ApiError(409, 'job_finished', `A tarefa já terminou (${job.status}). Nada foi alterado.`);
  if (!already && job.status === 'waiting_approval' && body.status !== 'failed') throw new ApiError(409, 'approval_pending', 'Aguardando a aprovação do Franklin no Jarvis. Consulte a tarefa e só continue quando o status for running.', { retryable: true });
  const set: Row = { status: body.status, last_actor: 'muse', message: body.message ?? null };
  if (body.status === 'succeeded') Object.assign(set, { progress: 100, result: body.result });
  else if (body.progress !== undefined) set.progress = body.progress;
  return {
    action: 'job.status', summary: `Tarefa delegada “${job.title}” ${LABEL[body.status as string]}`, entityType: 'muse_job', entityId: id,
    before: { status: job.status, progress: job.progress }, preview: set, destructive: false, undo: null,
    apply: async () => {
      if (already) return { entityId: id, after: { status: job.status } };
      // Só grava se nada mudou desde a leitura (ex.: o dono cancelou no meio).
      const row = must(await pc.db.from('muse_jobs').update(set).eq('id', id).eq('user_id', pc.userId).eq('attempt', body.attempt as number).eq('status', job.status as string).select('status,progress').maybeSingle(), 'atualizar tarefa delegada') as Row | null;
      if (!row) throw new ApiError(409, 'job_changed', 'A tarefa mudou enquanto era atualizada. Consulte o estado atual e tente de novo.', { retryable: true });
      return { entityId: id, after: row };
    },
  };
}

export interface NewJob { id: string; title: string; instructions: string; deadline_hours: number; origin: 'app' | 'assistant' }

/** O id vem do app: repetir o mesmo pedido devolve a mesma tarefa, sem duplicar. */
export async function createJob(db: SupabaseClient, userId: string, j: NewJob, now: Date): Promise<Row> {
  const key = must(await db.from('api_tokens').select('id').eq('user_id', userId).eq('kind', 'muse').is('revoked_at', null).gt('expires_at', now.toISOString()).limit(1), 'consultar chaves do Muse') as Row[];
  if (!key.length) throw new ApiError(409, 'muse_not_connected', 'O Muse ainda não está conectado. Gere a chave dele em Configurações → Muse.');
  const res = await db.from('muse_jobs').insert({
    id: j.id, user_id: userId, title: j.title, instructions: j.instructions, origin: j.origin, deadline_at: new Date(now.getTime() + j.deadline_hours * 3600_000).toISOString(),
  }).select(COLS).single();
  if (res.error?.code === '23505') return read(db, userId, j.id);
  return must(res, 'delegar tarefa') as Row;
}

export async function decideJob(db: SupabaseClient, userId: string, id: string, decision: 'approve' | 'cancel' | 'retry', expectedUpdatedAt: string, now: Date): Promise<Row> {
  const job = await read(db, userId, id);
  // A decisão vale para o que o dono viu na tela, não para uma pergunta que chegou depois.
  if (Date.parse(job.updated_at as string) !== Date.parse(expectedUpdatedAt)) throw new ApiError(409, 'job_changed', 'A tarefa mudou desde que você a abriu. Confira o estado atual.');
  const allowed = { approve: ['waiting_approval'], cancel: ['queued', 'running', 'waiting_approval'], retry: ['failed', 'expired'] }[decision];
  if (!allowed.includes(job.status as string)) throw new ApiError(409, 'invalid_decision', 'Esta decisão não se aplica ao estado atual da tarefa.');
  if (decision === 'retry' && (job.attempt as number) >= 5) throw new ApiError(409, 'retry_limit', 'Limite de 5 tentativas atingido. Crie uma nova tarefa.');
  const set: Row = decision === 'approve' ? { status: 'running', message: `Aprovado: ${job.message ?? ''}`.slice(0, 1000) }
    : decision === 'cancel' ? { status: 'cancelled', message: 'Cancelada pelo dono.' }
    : { status: 'queued', attempt: (job.attempt as number) + 1, deadline_at: new Date(now.getTime() + 24 * 3600_000).toISOString() };
  const row = must(await db.from('muse_jobs').update({ ...set, last_actor: 'user' }).eq('id', id).eq('user_id', userId).eq('updated_at', job.updated_at as string).select(COLS).maybeSingle(), 'registrar a decisão') as Row | null;
  if (!row) throw new ApiError(409, 'job_changed', 'A tarefa mudou enquanto a decisão era registrada. Confira o estado atual.');
  return row;
}
