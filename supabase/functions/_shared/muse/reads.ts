/**
 * Leituras do Muse (jarvis:read). Regras:
 *  • todo SELECT filtra por user_id (o servidor usa a chave de serviço);
 *  • erro de consulta vira erro HTTP — NUNCA uma lista vazia;
 *  • nenhum número é inventado: totais saem dos registros, por moeda, e o que não existe vem vazio de forma explícita.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { buildBriefing, globalSearch } from '../../../../src/core/agent/tools.ts';
import { buildRadar } from '../../../../src/core/agent/businessTools.ts';
import { loadEventsInRange, routineProgress } from '../../../../src/core/agent/insights.ts';
import { localDateKey, localDateOf, parseLocalDateKey, addDaysLocal } from '../../../../src/core/time.ts';
import { makeToolContext } from './ctx.ts';
import { ApiError, cents, fromCents, isUuid, must } from './util.ts';
import { debtBalance } from './actions.ts';

type Row = Record<string, unknown>;

export interface ReadCtx {
  db: SupabaseClient;
  userId: string;
  now: Date;
  query: URLSearchParams;
  params: Record<string, string>;
}

export interface ReadResult {
  data: unknown;
  meta?: Record<string, unknown>;
}

const bad = (m: string) => new ApiError(400, 'invalid_parameter', m);

function limitOf(q: URLSearchParams, def = 50, max = 200) {
  const raw = q.get('limit');
  if (raw === null) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw bad(`limit deve ser um inteiro entre 1 e ${max}.`);
  return n;
}
function dateParam(q: URLSearchParams, k: string): string | null {
  const v = q.get(k);
  if (v === null) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) throw bad(`${k} deve ser YYYY-MM-DD.`);
  return v;
}
function isoParam(q: URLSearchParams, k: string): string | null {
  const v = q.get(k);
  if (v === null) return null;
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw bad(`${k} deve ser uma data/hora ISO 8601.`);
  return new Date(t).toISOString();
}
function enumParam(q: URLSearchParams, k: string, allowed: string[]): string[] | null {
  const v = q.get(k);
  if (v === null) return null;
  const list = v.split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length || list.some((x) => !allowed.includes(x))) throw bad(`${k} aceita: ${allowed.join(', ')}.`);
  return list;
}
const term = (q: URLSearchParams, k = 'q') => {
  const v = (q.get(k) ?? '').replace(/[%,()*\\]/g, ' ').trim().slice(0, 100);
  return v || null;
};

function list<T>(rows: T[], limit: number): ReadResult {
  const truncated = rows.length > limit;
  const data = truncated ? rows.slice(0, limit) : rows;
  return { data, meta: { count: data.length, limit, truncated } };
}

const TASK_COLS = 'id,title,description,category,priority,status,due_at,all_day,project_id,recurrence,notes,completed_at,created_at,updated_at';

export async function tasks(c: ReadCtx): Promise<ReadResult> {
  const limit = limitOf(c.query);
  const status = enumParam(c.query, 'status', ['todo', 'in_progress', 'done', 'cancelled']);
  const priority = enumParam(c.query, 'priority', ['low', 'medium', 'high', 'urgent']);
  const project = c.query.get('project_id');
  if (project && !isUuid(project)) throw bad('project_id inválido.');
  let q = c.db.from('tasks').select(TASK_COLS).eq('user_id', c.userId).is('deleted_at', null);
  if (c.query.get('overdue') === 'true') q = q.in('status', ['todo', 'in_progress']).lt('due_at', c.now.toISOString());
  else if (status) q = q.in('status', status);
  else q = q.in('status', ['todo', 'in_progress']); // padrão: o que está em aberto
  if (priority) q = q.in('priority', priority);
  if (project) q = q.eq('project_id', project);
  const from = isoParam(c.query, 'due_from');
  const to = isoParam(c.query, 'due_to');
  if (from) q = q.gte('due_at', from);
  if (to) q = q.lte('due_at', to);
  const t = term(c.query);
  if (t) q = q.ilike('title', `%${t}%`);
  const rows = must(await q.order('due_at', { ascending: true, nullsFirst: false }).limit(limit + 1), 'consultar tarefas') as Row[];
  return list(rows, limit);
}

export async function taskById(c: ReadCtx): Promise<ReadResult> {
  const { data, error } = await c.db.from('tasks').select(TASK_COLS).eq('id', c.params.id).eq('user_id', c.userId).is('deleted_at', null).maybeSingle();
  if (error) must({ data: null, error }, 'consultar tarefa');
  if (!data) throw new ApiError(404, 'not_found', 'Tarefa não encontrada.');
  const subs = must(await c.db.from('task_subtasks').select('id,title,done,position').eq('user_id', c.userId).eq('task_id', c.params.id).order('position'), 'consultar subtarefas');
  return { data: { ...data, subtasks: subs } };
}

export async function events(c: ReadCtx): Promise<ReadResult> {
  const ctx = await makeToolContext(c.db, c.userId, c.now);
  const today = localDateOf(c.now, ctx.tz);
  const from = dateParam(c.query, 'from');
  const to = dateParam(c.query, 'to');
  const f = from ? parseLocalDateKey(from) : today;
  const t = to ? parseLocalDateKey(to) : addDaysLocal(f, 7);
  const days = (Date.parse(`${localDateKey(t)}T00:00:00Z`) - Date.parse(`${localDateKey(f)}T00:00:00Z`)) / 86_400_000;
  if (days < 0 || days > 92) throw bad('O intervalo deve ter entre 0 e 92 dias.');
  let inst;
  try {
    inst = await loadEventsInRange(ctx.repo, f, t, ctx.tz);
  } catch (e) {
    throw new ApiError(503, 'query_failed', `Falha ao consultar a agenda: ${e instanceof Error ? e.message.slice(0, 120) : 'erro'}`, { retryable: true });
  }
  const limit = limitOf(c.query, 100, 300);
  return { ...list(inst.map((i) => ({ event_id: i.event.id, occurrence_key: i.key, title: i.event.title, start_at: i.start.toISOString(), end_at: i.end.toISOString(), all_day: i.event.all_day, location: i.event.location, description: i.event.description, recurring: Boolean(i.event.recurrence), project_id: i.event.project_id })), limit), };
}

const NOTE_COLS = 'id,title,folder,tags,pinned,favorite,project_id,created_at,updated_at';

export async function notes(c: ReadCtx): Promise<ReadResult> {
  const limit = limitOf(c.query, 30, 100);
  let q = c.db.from('notes').select(`${NOTE_COLS},content_text`).eq('user_id', c.userId).is('deleted_at', null);
  const t = term(c.query);
  if (t) for (const w of t.split(/\s+/).slice(0, 6)) q = q.or(`title.ilike.%${w}%,content_text.ilike.%${w}%,folder.ilike.%${w}%`);
  const folder = c.query.get('folder');
  if (folder) q = q.eq('folder', folder);
  const rows = must(await q.order('updated_at', { ascending: false }).limit(limit + 1), 'consultar notas') as Row[];
  return list(rows.map((r) => ({ ...r, excerpt: String(r.content_text ?? '').slice(0, 300), content_text: undefined })), limit);
}

export async function noteById(c: ReadCtx): Promise<ReadResult> {
  const { data, error } = await c.db.from('notes').select(`${NOTE_COLS},content_text`).eq('id', c.params.id).eq('user_id', c.userId).is('deleted_at', null).maybeSingle();
  if (error) must({ data: null, error }, 'consultar nota');
  if (!data) throw new ApiError(404, 'not_found', 'Nota não encontrada.');
  const text = String((data as Row).content_text ?? '');
  return { data: { ...data, content_text: text.slice(0, 20_000) }, meta: { content_truncated: text.length > 20_000 } };
}

export async function memories(c: ReadCtx): Promise<ReadResult> {
  const limit = limitOf(c.query, 50, 200);
  let q = c.db.from('user_memories').select('id,category,content,created_at').eq('user_id', c.userId).eq('active', true);
  const t = term(c.query);
  if (t) q = q.ilike('content', `%${t}%`);
  return list(must(await q.order('created_at', { ascending: false }).limit(limit + 1), 'consultar memórias') as Row[], limit);
}

/* ------------------------------ busca unificada ------------------------------ */
interface Hit {
  type: string;
  id: string;
  title: string;
  excerpt: string;
  date: string | null;
  origin: { table: string; id: string; link: string };
}

const TABLE_OF: Record<string, string> = { note: 'notes', task: 'tasks', event: 'calendar_events', project: 'projects', memory: 'user_memories' };

export async function search(c: ReadCtx): Promise<ReadResult> {
  const t = term(c.query);
  if (!t) throw bad('Informe q (texto da busca).');
  const limit = limitOf(c.query, 20, 50);
  const ctx = await makeToolContext(c.db, c.userId, c.now);
  let base;
  try {
    base = await globalSearch(ctx, t, limit);
  } catch (e) {
    throw new ApiError(503, 'query_failed', `Falha na busca: ${e instanceof Error ? e.message.slice(0, 120) : 'erro'}`, { retryable: true });
  }
  const hits: Hit[] = base.map((h) => ({ type: h.type, id: h.id, title: h.title, excerpt: h.excerpt, date: h.date, origin: { table: TABLE_OF[h.type], id: h.id, link: h.link } }));
  const [goals, debts, expenses, alerts] = await Promise.all([
    c.db.from('goals').select('id,title,status,due_date').eq('user_id', c.userId).ilike('title', `%${t}%`).limit(limit),
    c.db.from('debts').select('id,creditor,description,due_date,status').eq('user_id', c.userId).or(`creditor.ilike.%${t}%,description.ilike.%${t}%`).limit(limit),
    c.db.from('expenses').select('id,description,category,amount,spent_on').eq('user_id', c.userId).or(`description.ilike.%${t}%,category.ilike.%${t}%`).limit(limit),
    c.db.from('alerts').select('id,title,body,created_at').eq('user_id', c.userId).or(`title.ilike.%${t}%,body.ilike.%${t}%`).limit(limit),
  ]);
  for (const r of must(goals, 'buscar metas') as Row[]) hits.push({ type: 'goal', id: r.id as string, title: r.title as string, excerpt: `meta ${r.status}`, date: (r.due_date as string) ?? null, origin: { table: 'goals', id: r.id as string, link: '/executivo' } });
  for (const r of must(debts, 'buscar dívidas') as Row[]) hits.push({ type: 'debt', id: r.id as string, title: r.creditor as string, excerpt: (r.description as string) ?? `dívida ${r.status}`, date: (r.due_date as string) ?? null, origin: { table: 'debts', id: r.id as string, link: '/executivo' } });
  for (const r of must(expenses, 'buscar despesas') as Row[]) hits.push({ type: 'expense', id: r.id as string, title: (r.description as string) ?? (r.category as string), excerpt: `${r.category} — R$ ${r.amount}`, date: r.spent_on as string, origin: { table: 'expenses', id: r.id as string, link: '/executivo' } });
  for (const r of must(alerts, 'buscar alertas') as Row[]) hits.push({ type: 'alert', id: r.id as string, title: r.title as string, excerpt: (r.body as string) ?? '', date: r.created_at as string, origin: { table: 'alerts', id: r.id as string, link: '/executivo' } });
  const types = enumParam(c.query, 'types', ['note', 'task', 'event', 'project', 'memory', 'goal', 'debt', 'expense', 'alert']);
  const out = types ? hits.filter((h) => types.includes(h.type)) : hits;
  return { data: out, meta: { query: t, count: out.length, sources: [...new Set(out.map((h) => h.origin.table))] } };
}

/* ------------------------------ projetos, rotinas, metas ------------------------------ */
export async function projects(c: ReadCtx): Promise<ReadResult> {
  const limit = limitOf(c.query, 50, 100);
  const rows = must(await c.db.from('projects').select('id,name,description,objective,status,priority,due_date,created_at,updated_at').eq('user_id', c.userId).is('deleted_at', null).order('updated_at', { ascending: false }).limit(limit + 1), 'consultar projetos') as Row[];
  const shown = rows.slice(0, limit);
  const tasks = shown.length ? must(await c.db.from('tasks').select('project_id,status').eq('user_id', c.userId).is('deleted_at', null).in('project_id', shown.map((p) => p.id as string)), 'consultar etapas') as Row[] : [];
  return list(shown.map((p) => {
    const mine = tasks.filter((t) => t.project_id === p.id);
    const done = mine.filter((t) => t.status === 'done').length;
    return { ...p, steps: { total: mine.length, done, open: mine.filter((t) => t.status === 'todo' || t.status === 'in_progress').length, percent: mine.length ? Math.round((done / mine.length) * 100) : null } };
  }), limit);
}

export async function projectById(c: ReadCtx): Promise<ReadResult> {
  const { data, error } = await c.db.from('projects').select('id,name,description,objective,status,priority,due_date,created_at,updated_at').eq('id', c.params.id).eq('user_id', c.userId).is('deleted_at', null).maybeSingle();
  if (error) must({ data: null, error }, 'consultar projeto');
  if (!data) throw new ApiError(404, 'not_found', 'Projeto não encontrado.');
  const [steps, updates] = await Promise.all([
    c.db.from('tasks').select('id,title,status,priority,due_at,completed_at').eq('user_id', c.userId).eq('project_id', c.params.id).is('deleted_at', null).order('position').limit(200),
    c.db.from('project_updates').select('id,note,progress,source,created_at').eq('user_id', c.userId).eq('project_id', c.params.id).order('created_at', { ascending: false }).limit(20),
  ]);
  return { data: { ...data, steps: must(steps, 'consultar etapas'), updates: must(updates, 'consultar andamentos') } };
}

export async function routines(c: ReadCtx): Promise<ReadResult> {
  const ctx = await makeToolContext(c.db, c.userId, c.now);
  let prog;
  try {
    prog = await routineProgress(ctx.repo, localDateOf(c.now, ctx.tz));
  } catch (e) {
    throw new ApiError(503, 'query_failed', `Falha ao consultar rotinas: ${e instanceof Error ? e.message.slice(0, 120) : 'erro'}`, { retryable: true });
  }
  return { data: prog.map((p) => ({ id: p.routine.id, name: p.routine.name, category: p.routine.category, days: p.routine.days, time: p.routine.time, target_per_week: p.routine.target_per_week, planned_this_week: p.planned, done_this_week: p.done, done_today: p.doneToday, scheduled_today: p.scheduledToday })), meta: { count: prog.length, week: 'segunda a domingo (fuso do usuário)' } };
}

export async function goals(c: ReadCtx): Promise<ReadResult> {
  const status = enumParam(c.query, 'status', ['active', 'achieved', 'paused', 'dropped']) ?? ['active'];
  const rows = must(await c.db.from('goals').select('id,title,project_label,metric,target,current,unit,due_date,status,updated_at').eq('user_id', c.userId).in('status', status).order('due_date', { ascending: true, nullsFirst: false }), 'consultar metas') as Row[];
  return { data: rows.map((g) => ({ ...g, percent: g.target ? Math.round((Number(g.current) / Number(g.target)) * 100) : null })), meta: { count: rows.length } };
}

/* ------------------------------ finanças ------------------------------ */
function monthRange(q: URLSearchParams, now: Date, tz: string) {
  const m = q.get('month');
  if (m !== null && !/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw bad('month deve ser YYYY-MM.');
  const month = m ?? localDateKey(localDateOf(now, tz)).slice(0, 7);
  const [y, mo] = month.split('-').map(Number);
  const next = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
  return { month, from: `${month}-01`, to: `${next}-01` };
}

function sumByCurrency(rows: Row[], field = 'amount') {
  const out: Record<string, number> = {};
  for (const r of rows) out[r.currency as string] = (out[r.currency as string] ?? 0) + cents(r[field]);
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, fromCents(v)]));
}

export async function expenses(c: ReadCtx): Promise<ReadResult> {
  const ctx = await makeToolContext(c.db, c.userId, c.now);
  const { month, from, to } = monthRange(c.query, c.now, ctx.tz);
  const limit = limitOf(c.query, 100, 300);
  let q = c.db.from('expenses').select('id,amount,currency,category,description,spent_on,project_label').eq('user_id', c.userId).gte('spent_on', from).lt('spent_on', to);
  const cat = c.query.get('category');
  if (cat) q = q.eq('category', cat);
  // Totais saem de TODAS as linhas do período; a lista devolvida respeita o limite.
  const all = must(await q.order('spent_on', { ascending: false }), 'consultar despesas') as Row[];
  const byCat: Record<string, number> = {};
  for (const r of all) byCat[`${r.category}|${r.currency}`] = (byCat[`${r.category}|${r.currency}`] ?? 0) + cents(r.amount);
  return {
    data: all.slice(0, limit),
    meta: { month, count: all.length, returned: Math.min(all.length, limit), truncated: all.length > limit, total_by_currency: sumByCurrency(all), by_category: Object.entries(byCat).map(([k, v]) => ({ category: k.split('|')[0], currency: k.split('|')[1], total: fromCents(v) })).sort((a, b) => b.total - a.total) },
  };
}

type DebtRow = Row & { paid: number; balance: number };
async function loadDebts(c: ReadCtx, status: string[]): Promise<DebtRow[]> {
  const debts = must(await c.db.from('debts').select('id,creditor,description,original_amount,currency,due_date,status,project_label,created_at').eq('user_id', c.userId).in('status', status).order('due_date', { ascending: true, nullsFirst: false }), 'consultar dívidas') as Row[];
  const pays = debts.length ? must(await c.db.from('debt_payments').select('debt_id,amount').eq('user_id', c.userId).in('debt_id', debts.map((d) => d.id as string)), 'consultar pagamentos') as Row[] : [];
  return debts.map((d) => {
    const paid = pays.filter((p) => p.debt_id === d.id).reduce((a, p) => a + cents(p.amount), 0);
    return { ...d, paid: fromCents(paid), balance: fromCents(cents(d.original_amount) - paid) } as DebtRow;
  });
}

export async function debts(c: ReadCtx): Promise<ReadResult> {
  const status = enumParam(c.query, 'status', ['open', 'paid', 'cancelled']) ?? ['open'];
  const rows = await loadDebts(c, status);
  return { data: rows, meta: { count: rows.length, status } };
}

export async function debtById(c: ReadCtx): Promise<ReadResult> {
  const { debt, paidCents, balanceCents } = await debtBalance(c.db, c.userId, c.params.id);
  const payments = must(await c.db.from('debt_payments').select('id,amount,paid_on,note,source,created_at').eq('user_id', c.userId).eq('debt_id', c.params.id).order('paid_on', { ascending: false }), 'consultar pagamentos');
  return { data: { ...debt, paid: fromCents(paidCents), balance: fromCents(balanceCents), payments } };
}

export async function financeSummary(c: ReadCtx): Promise<ReadResult> {
  const ctx = await makeToolContext(c.db, c.userId, c.now);
  const today = localDateKey(localDateOf(c.now, ctx.tz));
  const days = c.query.get('days') === null ? 7 : Number(c.query.get('days'));
  if (!Number.isInteger(days) || days < 0 || days > 90) throw bad('days deve ser um inteiro entre 0 e 90.');
  const horizon = localDateKey(addDaysLocal(parseLocalDateKey(today), days));
  const open = await loadDebts(c, ['open']);
  const { month, from, to } = monthRange(c.query, c.now, ctx.tz);
  const exp = must(await c.db.from('expenses').select('amount,currency,category').eq('user_id', c.userId).gte('spent_on', from).lt('spent_on', to), 'consultar despesas') as Row[];
  const dueTotal: Record<string, number> = {};
  for (const d of open) dueTotal[d.currency as string] = (dueTotal[d.currency as string] ?? 0) + cents(d.balance);
  const slim = (d: (typeof open)[number]) => ({ id: d.id, creditor: d.creditor, description: d.description, due_date: d.due_date, balance: d.balance, currency: d.currency });
  const byCat: Record<string, number> = {};
  for (const r of exp) byCat[`${r.category}|${r.currency}`] = (byCat[`${r.category}|${r.currency}`] ?? 0) + cents(r.amount);
  return {
    data: {
      as_of: c.now.toISOString(), timezone: ctx.tz, today,
      debts: {
        open_count: open.length,
        total_due: Object.fromEntries(Object.entries(dueTotal).map(([k, v]) => [k, fromCents(v)])),
        overdue: open.filter((d) => d.due_date && (d.due_date as string) < today).map(slim),
        due_within_days: { days, until: horizon, items: open.filter((d) => d.due_date && (d.due_date as string) >= today && (d.due_date as string) <= horizon).map(slim) },
        without_due_date: open.filter((d) => !d.due_date).length,
      },
      expenses: { month, count: exp.length, total_by_currency: sumByCurrency(exp), by_category: Object.entries(byCat).map(([k, v]) => ({ category: k.split('|')[0], currency: k.split('|')[1], total: fromCents(v) })).sort((a, b) => b.total - a.total) },
    },
    meta: { source: 'registros do Jarvis (debts, debt_payments, expenses)', note: 'Totais por moeda, calculados dos registros; sem estimativas.' },
  };
}

export async function alerts(c: ReadCtx): Promise<ReadResult> {
  const limit = limitOf(c.query, 50, 200);
  const sev = enumParam(c.query, 'severity', ['info', 'warning', 'critical']);
  let q = c.db.from('alerts').select('id,severity,title,body,source,link,read_at,created_at').eq('user_id', c.userId);
  if (c.query.get('unread') !== 'false') q = q.is('read_at', null);
  if (sev) q = q.in('severity', sev);
  return list(must(await q.order('created_at', { ascending: false }).limit(limit + 1), 'consultar alertas') as Row[], limit);
}

const JOB_COLS = 'id,title,instructions,origin,status,attempt,progress,message,result,deadline_at,finished_at,created_at,updated_at';

export async function jobs(c: ReadCtx): Promise<ReadResult> {
  const limit = limitOf(c.query, 20, 50);
  const st = enumParam(c.query, 'status', ['queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'expired']) ?? ['queued', 'running', 'waiting_approval'];
  return list(must(await c.db.from('muse_jobs').select(JOB_COLS).eq('user_id', c.userId).in('status', st).order('created_at', { ascending: false }).limit(limit + 1), 'consultar tarefas delegadas') as Row[], limit);
}

export async function jobById(c: ReadCtx): Promise<ReadResult> {
  const job = must(await c.db.from('muse_jobs').select(JOB_COLS).eq('id', c.params.id).eq('user_id', c.userId).maybeSingle(), 'consultar tarefa delegada') as Row | null;
  if (!job) throw new ApiError(404, 'not_found', 'Tarefa delegada não encontrada.');
  const history = must(await c.db.from('muse_job_events').select('attempt,status,actor,progress,message,created_at').eq('job_id', c.params.id).eq('user_id', c.userId).order('id').limit(200), 'consultar histórico da tarefa');
  return { data: { ...job, history } };
}

export async function briefing(c: ReadCtx): Promise<ReadResult> {
  const ctx = await makeToolContext(c.db, c.userId, c.now);
  const date = dateParam(c.query, 'date') ?? undefined;
  let b, radar;
  try {
    [b, radar] = await Promise.all([buildBriefing(ctx, date), buildRadar(ctx)]);
  } catch (e) {
    throw new ApiError(503, 'query_failed', `Falha ao montar o briefing: ${e instanceof Error ? e.message.slice(0, 120) : 'erro'}`, { retryable: true });
  }
  const fin = await financeSummary({ ...c, query: new URLSearchParams({ days: '3' }) });
  const f = (fin.data as { debts: { overdue: unknown[]; due_within_days: { items: unknown[] }; total_due: unknown } }).debts;
  return {
    data: {
      greeting: b.greeting, facts: b.facts, suggestions: b.suggestions,
      radar: radar.slice(0, 15).map((r) => ({ kind: r.kind, title: r.title, detail: r.detail, severity: r.severity })),
      finance: { overdue_debts: f.overdue, due_in_3_days: f.due_within_days.items, total_due: f.total_due },
    },
    meta: { generated_at: c.now.toISOString(), timezone: ctx.tz, source: 'tarefas, agenda, hábitos, alertas e finanças do Jarvis' },
  };
}

export async function audit(c: ReadCtx): Promise<ReadResult> {
  const limit = limitOf(c.query, 30, 100);
  const rows = must(await c.db.from('muse_audit').select('id,origin,action,entity_type,entity_id,summary,status,reversible,error,undone_at,created_at').eq('user_id', c.userId).order('created_at', { ascending: false }).limit(limit + 1), 'consultar auditoria') as Row[];
  return list(rows, limit);
}

export async function confirmationById(c: ReadCtx): Promise<ReadResult> {
  if (!isUuid(c.params.id)) throw bad('id inválido.');
  const { data, error } = await c.db.from('muse_confirmations').select('id,action,summary,status,approved_via,expires_at,approved_at,consumed_at,created_at').eq('id', c.params.id).eq('user_id', c.userId).maybeSingle();
  if (error) must({ data: null, error }, 'consultar confirmação');
  if (!data) throw new ApiError(404, 'not_found', 'Confirmação não encontrada.');
  const expired = new Date((data as Row).expires_at as string) <= c.now && ['pending', 'approved'].includes((data as Row).status as string);
  return { data: { ...data, status: expired ? 'expired' : (data as Row).status } };
}
