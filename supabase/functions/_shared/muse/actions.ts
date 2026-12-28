/**
 * Escritas do Muse no Jarvis. Cada ação monta um Plan (pré-visualização, “antes”, como desfazer)
 * e só o `apply` altera dados. Reaproveita a lógica do agente (completar tarefa recorrente, texto → HTML).
 */
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { cancelReminders, completeTaskById, moveReminders, textToHtml } from '../../../../src/core/agent/tools.ts';
import type { Task } from '../../../../src/core/types.ts';
import { localDateKey, localDateOf } from '../../../../src/core/time.ts';
import { makeToolContext } from './ctx.ts';
import { ApiError, cents, dbFail, fromCents, must, mustOk } from './util.ts';
import type { Plan, PlanCtx, UndoOp } from './write.ts';

type Row = Record<string, unknown>;

export interface ActionDef {
  method: 'POST' | 'PATCH' | 'DELETE';
  path: string;
  action: string;
  summary: string;
  schema: z.ZodType | null;
  destructive: boolean;
  build(pc: PlanCtx, input: Row, params: Record<string, string>): Promise<Plan>;
}

/* ------------------------------ campos comuns ------------------------------ */
const Priority = z.enum(['low', 'medium', 'high', 'urgent']);
const IsoDateTime = z.string().datetime({ offset: true });
const DateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s), 'data inválida');
const Uuid = z.string().uuid();
const Money = z.union([z.number(), z.string()]).transform((v, ctx) => {
  const ok = typeof v === 'number' ? Number.isFinite(v) && Math.round(v * 100) / 100 === v : /^\d{1,10}([.,]\d{1,2})?$/.test(v);
  const n = typeof v === 'number' ? v : Number(v.replace(',', '.'));
  if (!ok || !(n > 0) || n > 100_000_000) {
    ctx.addIssue({ code: 'custom', message: 'valor inválido: use número positivo com até 2 casas decimais (ex.: 1234.56), sem separador de milhar' });
    return z.NEVER;
  }
  return cents(n);
});

const pick = (row: Row, keys: string[]) => Object.fromEntries(keys.map((k) => [k, row[k] ?? null]));
const stripOwner = (row: Row) => {
  const { user_id: _u, ...rest } = row;
  return rest;
};

/* ------------------------------ acesso a dados ------------------------------ */
async function getOwned(db: SupabaseClient, table: string, id: string, userId: string, label: string, soft = true): Promise<Row> {
  let q = db.from(table).select('*').eq('id', id).eq('user_id', userId);
  if (soft) q = q.is('deleted_at', null);
  const row = must(await q.maybeSingle(), `ler ${label}`);
  if (!row) throw new ApiError(404, 'not_found', `${label} não encontrado(a).`);
  return row as Row;
}

/** Insere com id determinístico. Se a linha já existe (retry), devolve a existente — nunca duplica. */
async function insertOnce(db: SupabaseClient, table: string, row: Row & { id: string; user_id: string }): Promise<Row> {
  const res = await db.from(table).insert(row).select('*').single();
  if (!res.error) return res.data as Row;
  if (res.error.code === '23505') {
    const ex = await db.from(table).select('*').eq('id', row.id).eq('user_id', row.user_id).maybeSingle();
    if (ex.data) return ex.data as Row;
  }
  dbFail(res.error, table);
}

async function updateOwned(db: SupabaseClient, table: string, id: string, userId: string, set: Row): Promise<Row> {
  return must(await db.from(table).update(set).eq('id', id).eq('user_id', userId).select('*').single(), `atualizar ${table}`) as Row;
}

const softDelete = (table: string, id: string, now: Date): UndoOp => ({ op: 'update', table, id, set: { deleted_at: now.toISOString() } });
const restore = (table: string, id: string): UndoOp => ({ op: 'update', table, id, set: { deleted_at: null } });
const brl = (c: number) => fromCents(c).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const dryId = (pc: PlanCtx, id: string) => (pc.dryRun ? null : id);

/* ------------------------------ tarefas ------------------------------ */
const TaskCreate = z.strictObject({
  title: z.string().trim().min(1).max(200), description: z.string().max(5000).optional(), category: z.string().max(60).optional(),
  priority: Priority.optional(), due_at: IsoDateTime.optional(), all_day: z.boolean().optional(), project_id: Uuid.optional(),
  notes: z.string().max(5000).optional(), status: z.enum(['todo', 'in_progress']).optional(),
});
const TaskPatch = z.strictObject({
  title: z.string().trim().min(1).max(200), description: z.string().max(5000).nullable(), category: z.string().max(60).nullable(), priority: Priority,
  status: z.enum(['todo', 'in_progress', 'cancelled']), due_at: IsoDateTime.nullable(), all_day: z.boolean(), project_id: Uuid.nullable(), notes: z.string().max(5000).nullable(),
}).partial().refine((o) => Object.keys(o).length > 0, 'informe ao menos um campo para alterar');
const TaskBulk = z.strictObject({
  action: z.enum(['complete', 'cancel', 'delete', 'set_priority']), ids: z.array(Uuid).min(2).max(50), priority: Priority.optional(),
}).refine((o) => o.action !== 'set_priority' || o.priority, { message: 'priority é obrigatório em set_priority' });

async function tasksCreate(pc: PlanCtx, i: Row): Promise<Plan> {
  const id = await pc.id('task');
  if (i.project_id) await getOwned(pc.db, 'projects', i.project_id as string, pc.userId, 'Projeto');
  const row: Row & { id: string; user_id: string } = {
    id, user_id: pc.userId, title: i.title, description: i.description ?? null, category: i.category ?? null, priority: i.priority ?? 'medium', status: i.status ?? 'todo',
    due_at: i.due_at ?? null, all_day: i.all_day ?? false, project_id: i.project_id ?? null, notes: i.notes ?? null, source: 'ai',
  };
  return {
    action: 'tasks.create', summary: `Criar tarefa “${row.title}”${row.due_at ? ` para ${row.due_at}` : ''}`, entityType: 'task', entityId: dryId(pc, id), before: null,
    preview: stripOwner(row), destructive: false, undo: [softDelete('tasks', id, pc.now)],
    apply: async () => ({ entityId: id, after: stripOwner(await insertOnce(pc.db, 'tasks', row)) }),
  };
}

async function tasksUpdate(pc: PlanCtx, i: Row, p: Record<string, string>): Promise<Plan> {
  const t = await getOwned(pc.db, 'tasks', p.id, pc.userId, 'Tarefa');
  const set: Row = { ...i };
  if (i.project_id) await getOwned(pc.db, 'projects', i.project_id as string, pc.userId, 'Projeto');
  if (i.status === 'todo' || i.status === 'in_progress') set.completed_at = null;
  const keys = Object.keys(set);
  const before = pick(t, keys);
  return {
    action: 'tasks.update', summary: `Alterar tarefa “${t.title}” (${Object.keys(i).join(', ')})`, entityType: 'task', entityId: p.id, before, preview: { ...before, ...set },
    destructive: false, undo: [{ op: 'update', table: 'tasks', id: p.id, set: before }],
    apply: async () => {
      const row = await updateOwned(pc.db, 'tasks', p.id, pc.userId, set);
      const ctx = await makeToolContext(pc.db, pc.userId, pc.now);
      if (row.status === 'cancelled') await cancelReminders(ctx, p.id);
      else if ('due_at' in set || 'all_day' in set) await moveReminders(ctx, p.id, { at: t.due_at as string | null, allDay: Boolean(t.all_day) }, { at: row.due_at as string | null, allDay: Boolean(row.all_day) });
      return { entityId: p.id, after: stripOwner(row) };
    },
  };
}

async function tasksComplete(pc: PlanCtx, _i: Row, p: Record<string, string>): Promise<Plan> {
  const t = (await getOwned(pc.db, 'tasks', p.id, pc.userId, 'Tarefa')) as unknown as Task;
  const before = pick(t as unknown as Row, ['status', 'completed_at']);
  return {
    action: 'tasks.complete', summary: t.status === 'done' ? `Tarefa “${t.title}” já está concluída (nada a fazer)` : `Concluir tarefa “${t.title}”${t.recurrence ? ' (recorrente: cria a próxima ocorrência)' : ''}`,
    entityType: 'task', entityId: p.id, before, preview: { status: 'done' }, destructive: false,
    // Tarefa recorrente gera a próxima ocorrência: não há desfazer automático seguro.
    undo: t.recurrence ? null : [{ op: 'update', table: 'tasks', id: p.id, set: before }],
    apply: async () => {
      const r = await completeTaskById(await makeToolContext(pc.db, pc.userId, pc.now), t);
      if (!r.ok) throw new ApiError(422, 'business_rule', r.message);
      return { entityId: p.id, after: { status: 'done', message: r.message } };
    },
  };
}

async function tasksDelete(pc: PlanCtx, _i: Row, p: Record<string, string>): Promise<Plan> {
  const t = await getOwned(pc.db, 'tasks', p.id, pc.userId, 'Tarefa');
  return {
    action: 'tasks.delete', summary: `Excluir a tarefa “${t.title}”${t.due_at ? ` (vence ${t.due_at})` : ''}`, entityType: 'task', entityId: p.id, before: pick(t, ['title', 'status', 'due_at']),
    preview: { deleted: true }, destructive: true, undo: [restore('tasks', p.id)],
    apply: async () => {
      await updateOwned(pc.db, 'tasks', p.id, pc.userId, { deleted_at: pc.now.toISOString() });
      await cancelReminders(await makeToolContext(pc.db, pc.userId, pc.now), p.id);
      return { entityId: p.id, after: { deleted: true } };
    },
  };
}

async function tasksBulk(pc: PlanCtx, i: Row): Promise<Plan> {
  const ids = [...new Set(i.ids as string[])];
  const rows = must(await pc.db.from('tasks').select('*').eq('user_id', pc.userId).in('id', ids).is('deleted_at', null), 'ler tarefas') as Row[];
  const missing = ids.filter((id) => !rows.some((r) => r.id === id));
  if (missing.length) throw new ApiError(422, 'some_not_found', 'Algumas tarefas não existem (ou já foram excluídas). Nada foi alterado.', { details: { missing } });
  const action = i.action as string;
  if (action === 'complete' && rows.some((r) => r.recurrence)) throw new ApiError(422, 'recurring_in_bulk', 'Há tarefas recorrentes: conclua uma a uma para gerar as próximas ocorrências.');
  const set: Row = action === 'complete' ? { status: 'done', completed_at: pc.now.toISOString() } : action === 'cancel' ? { status: 'cancelled' } : action === 'delete' ? { deleted_at: pc.now.toISOString() } : { priority: i.priority };
  const keys = Object.keys(set);
  const label = { complete: 'Concluir', cancel: 'Cancelar', delete: 'Excluir', set_priority: `Mudar a prioridade para ${i.priority} de` }[action];
  return {
    action: `tasks.bulk_${action}`, summary: `${label} ${rows.length} tarefas: ${rows.slice(0, 8).map((r) => `“${r.title}”`).join(', ')}${rows.length > 8 ? '…' : ''}`, entityType: 'task', entityId: null,
    before: rows.map((r) => ({ id: r.id, title: r.title, ...pick(r, keys) })), preview: { ids, set }, destructive: true,
    undo: rows.map((r) => ({ op: 'update' as const, table: 'tasks', id: r.id as string, set: pick(r, keys) })),
    apply: async () => {
      // Uma única instrução: tudo ou nada.
      mustOk(await pc.db.from('tasks').update(set).eq('user_id', pc.userId).in('id', ids), 'alterar tarefas em massa');
      if (action === 'complete' || action === 'delete' || action === 'cancel') await pc.db.from('reminders').update({ status: 'cancelled' }).eq('user_id', pc.userId).in('entity_id', ids).eq('status', 'pending');
      return { entityId: null, after: { affected: ids.length, set } };
    },
  };
}

/* ------------------------------ agenda e lembretes ------------------------------ */
const EventCreate = z.strictObject({
  title: z.string().trim().min(1).max(200), start_at: IsoDateTime, end_at: IsoDateTime.optional(), all_day: z.boolean().optional(),
  location: z.string().max(200).optional(), description: z.string().max(5000).optional(), participants: z.array(z.string().max(120)).max(30).optional(),
});
const ReminderCreate = z.strictObject({
  title: z.string().trim().min(1).max(200), remind_at: IsoDateTime, body: z.string().max(1000).optional(),
  entity_type: z.enum(['task', 'event', 'note']).optional(), entity_id: Uuid.optional(),
}).refine((o) => !o.entity_id || o.entity_type, { message: 'entity_type é obrigatório com entity_id' });

async function eventsCreate(pc: PlanCtx, i: Row): Promise<Plan> {
  const id = await pc.id('event');
  const start = new Date(i.start_at as string);
  const end = i.end_at ? new Date(i.end_at as string) : new Date(start.getTime() + (i.all_day ? 0 : 3600_000));
  if (end < start) throw new ApiError(422, 'invalid_value', 'end_at não pode ser anterior a start_at.');
  const row = { id, user_id: pc.userId, title: i.title, description: i.description ?? null, start_at: start.toISOString(), end_at: end.toISOString(), all_day: i.all_day ?? false, location: i.location ?? null, participants: i.participants ?? [], source: 'ai' };
  return {
    action: 'events.create', summary: `Agendar “${row.title}” em ${row.start_at}`, entityType: 'event', entityId: dryId(pc, id), before: null, preview: stripOwner(row), destructive: false,
    undo: [softDelete('calendar_events', id, pc.now)], apply: async () => ({ entityId: id, after: stripOwner(await insertOnce(pc.db, 'calendar_events', row)) }),
  };
}

async function eventsDelete(pc: PlanCtx, _i: Row, p: Record<string, string>): Promise<Plan> {
  const e = await getOwned(pc.db, 'calendar_events', p.id, pc.userId, 'Evento');
  return {
    action: 'events.delete', summary: `Excluir o evento “${e.title}” (${e.start_at})${e.recurrence ? ' — toda a série recorrente' : ''}`, entityType: 'event', entityId: p.id, before: pick(e, ['title', 'start_at', 'end_at']),
    preview: { deleted: true }, destructive: true, undo: [restore('calendar_events', p.id)],
    apply: async () => {
      await updateOwned(pc.db, 'calendar_events', p.id, pc.userId, { deleted_at: pc.now.toISOString() });
      await cancelReminders(await makeToolContext(pc.db, pc.userId, pc.now), p.id);
      return { entityId: p.id, after: { deleted: true } };
    },
  };
}

async function remindersCreate(pc: PlanCtx, i: Row): Promise<Plan> {
  const id = await pc.id('reminder');
  const remindAt = new Date(i.remind_at as string);
  if (remindAt.getTime() < pc.now.getTime() - 60_000) throw new ApiError(422, 'invalid_value', 'remind_at está no passado.');
  if (i.entity_id) {
    const table = { task: 'tasks', event: 'calendar_events', note: 'notes' }[i.entity_type as 'task'];
    await getOwned(pc.db, table, i.entity_id as string, pc.userId, 'Item do lembrete');
  }
  const row = { id, user_id: pc.userId, entity_type: i.entity_type ?? 'custom', entity_id: i.entity_id ?? null, title: i.title, body: i.body ?? null, remind_at: remindAt.toISOString() };
  return {
    action: 'reminders.create', summary: `Lembrete “${row.title}” em ${row.remind_at}`, entityType: 'reminder', entityId: dryId(pc, id), before: null, preview: stripOwner(row), destructive: false,
    undo: [{ op: 'update', table: 'reminders', id, set: { status: 'cancelled' } }],
    apply: async () => {
      try {
        return { entityId: id, after: stripOwner(await insertOnce(pc.db, 'reminders', row)) };
      } catch (e) {
        if (e instanceof ApiError && e.code === 'conflict') throw new ApiError(409, 'duplicate_reminder', 'Já existe um lembrete para este item neste horário.');
        throw e;
      }
    },
  };
}

/* ------------------------------ notas e memória ------------------------------ */
const NoteCreate = z.strictObject({
  title: z.string().trim().max(200).default(''), content: z.string().min(1).max(50_000), folder: z.string().max(80).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(), project_id: Uuid.optional(), pinned: z.boolean().optional(),
});
const NotePatch = z.strictObject({
  title: z.string().trim().max(200), content: z.string().min(1).max(50_000), append: z.string().min(1).max(50_000), folder: z.string().max(80).nullable(), tags: z.array(z.string().trim().min(1).max(40)).max(20),
}).partial().refine((o) => Object.keys(o).length > 0, 'informe ao menos um campo').refine((o) => !(o.content && o.append), 'use content OU append, não os dois');
const MemoryCreate = z.strictObject({ content: z.string().trim().min(3).max(500), category: z.string().trim().min(1).max(40).default('geral') });

async function notesCreate(pc: PlanCtx, i: Row): Promise<Plan> {
  const id = await pc.id('note');
  if (i.project_id) await getOwned(pc.db, 'projects', i.project_id as string, pc.userId, 'Projeto');
  const text = i.content as string;
  const row = { id, user_id: pc.userId, title: i.title ?? '', content: textToHtml(text), content_text: text.slice(0, 100_000), folder: i.folder ?? null, tags: i.tags ?? [], pinned: i.pinned ?? false, project_id: i.project_id ?? null, source: 'ai' };
  return {
    action: 'notes.create', summary: `Salvar nota${row.title ? ` “${row.title}”` : ''} (${text.length} caracteres)`, entityType: 'note', entityId: dryId(pc, id), before: null,
    preview: { ...stripOwner(row), content: undefined }, destructive: false, undo: [softDelete('notes', id, pc.now)],
    apply: async () => {
      const saved = stripOwner(await insertOnce(pc.db, 'notes', row));
      return { entityId: id, after: { id, title: saved.title, folder: saved.folder, tags: saved.tags, created_at: saved.created_at } };
    },
  };
}

async function notesUpdate(pc: PlanCtx, i: Row, p: Record<string, string>): Promise<Plan> {
  const n = await getOwned(pc.db, 'notes', p.id, pc.userId, 'Nota');
  const set: Row = {};
  for (const k of ['title', 'folder', 'tags']) if (k in i) set[k] = i[k];
  if (typeof i.content === 'string') Object.assign(set, { content: textToHtml(i.content), content_text: i.content.slice(0, 100_000) });
  if (typeof i.append === 'string') Object.assign(set, { content: `${n.content}${textToHtml(i.append)}`, content_text: `${n.content_text}\n\n${i.append}`.slice(0, 100_000) });
  const keys = Object.keys(set);
  const before = pick(n, keys);
  const big = String(n.content ?? '').length + String(n.content_text ?? '').length > 120_000;
  return {
    action: 'notes.update', summary: `Alterar a nota “${n.title || '(sem título)'}” (${Object.keys(i).join(', ')})`, entityType: 'note', entityId: p.id, before: big ? { omitted: 'nota grande' } : before,
    preview: { fields: keys }, destructive: false, undo: big ? null : [{ op: 'update', table: 'notes', id: p.id, set: before }],
    apply: async () => {
      await updateOwned(pc.db, 'notes', p.id, pc.userId, set);
      return { entityId: p.id, after: { id: p.id, updated_fields: keys } };
    },
  };
}

async function notesDelete(pc: PlanCtx, _i: Row, p: Record<string, string>): Promise<Plan> {
  const n = await getOwned(pc.db, 'notes', p.id, pc.userId, 'Nota');
  return {
    action: 'notes.delete', summary: `Excluir a nota “${n.title || '(sem título)'}”`, entityType: 'note', entityId: p.id, before: pick(n, ['title', 'folder']), preview: { deleted: true },
    destructive: true, undo: [restore('notes', p.id)],
    apply: async () => {
      await updateOwned(pc.db, 'notes', p.id, pc.userId, { deleted_at: pc.now.toISOString() });
      return { entityId: p.id, after: { deleted: true } };
    },
  };
}

async function memoriesCreate(pc: PlanCtx, i: Row): Promise<Plan> {
  const id = await pc.id('memory');
  const row = { id, user_id: pc.userId, category: i.category, content: i.content, source: 'ai' };
  return {
    action: 'memories.create', summary: `Guardar informação em Meu Cérebro: “${String(i.content).slice(0, 80)}”`, entityType: 'memory', entityId: dryId(pc, id), before: null, preview: stripOwner(row), destructive: false,
    undo: [{ op: 'update', table: 'user_memories', id, set: { active: false } }], apply: async () => ({ entityId: id, after: stripOwner(await insertOnce(pc.db, 'user_memories', row)) }),
  };
}

/* ------------------------------ finanças ------------------------------ */
const ExpenseCreate = z.strictObject({
  amount: Money, description: z.string().max(300).optional(), category: z.string().trim().min(1).max(60).optional(), spent_on: DateOnly.optional(), project_label: z.string().max(80).optional(),
});
const DebtCreate = z.strictObject({ creditor: z.string().trim().min(1).max(120), original_amount: Money, description: z.string().max(300).optional(), due_date: DateOnly.optional(), project_label: z.string().max(80).optional() });
const DebtPay = z.strictObject({ amount: Money, paid_on: DateOnly.optional(), note: z.string().max(300).optional() });

async function expensesCreate(pc: PlanCtx, i: Row): Promise<Plan> {
  const id = await pc.id('expense');
  const ctx = await makeToolContext(pc.db, pc.userId, pc.now);
  const row = { id, user_id: pc.userId, amount: fromCents(i.amount as number), currency: 'BRL', category: i.category ?? 'Geral', description: i.description ?? null, spent_on: i.spent_on ?? localDateKey(localDateOf(pc.now, ctx.tz)), project_label: i.project_label ?? null };
  return {
    action: 'expenses.create', summary: `Registrar despesa de ${brl(i.amount as number)}${row.description ? ` (${row.description})` : ''} em ${row.spent_on}`, entityType: 'expense', entityId: dryId(pc, id), before: null, preview: stripOwner(row),
    destructive: false, undo: [{ op: 'delete', table: 'expenses', id }], apply: async () => ({ entityId: id, after: stripOwner(await insertOnce(pc.db, 'expenses', row)) }),
  };
}

async function debtsCreate(pc: PlanCtx, i: Row): Promise<Plan> {
  const id = await pc.id('debt');
  const row = { id, user_id: pc.userId, creditor: i.creditor, description: i.description ?? null, original_amount: fromCents(i.original_amount as number), currency: 'BRL', due_date: i.due_date ?? null, project_label: i.project_label ?? null, source: 'muse' };
  return {
    action: 'debts.create', summary: `Registrar dívida com ${row.creditor}: ${brl(i.original_amount as number)}${row.due_date ? ` (vence ${row.due_date})` : ''}`, entityType: 'debt', entityId: dryId(pc, id), before: null, preview: stripOwner(row),
    destructive: false, undo: [{ op: 'delete', table: 'debts', id }], apply: async () => ({ entityId: id, after: stripOwner(await insertOnce(pc.db, 'debts', row)) }),
  };
}

export async function debtBalance(db: SupabaseClient, userId: string, debtId: string) {
  const debt = await getOwned(db, 'debts', debtId, userId, 'Dívida', false);
  const pays = must(await db.from('debt_payments').select('amount').eq('user_id', userId).eq('debt_id', debtId), 'ler pagamentos') as { amount: number }[];
  const paid = pays.reduce((a, p) => a + cents(p.amount), 0);
  return { debt, paidCents: paid, balanceCents: cents(debt.original_amount) - paid };
}

async function debtsPay(pc: PlanCtx, i: Row, p: Record<string, string>): Promise<Plan> {
  const { debt, paidCents, balanceCents } = await debtBalance(pc.db, pc.userId, p.id);
  if (debt.status !== 'open') throw new ApiError(422, 'business_rule', `A dívida não está em aberto (estado: ${debt.status}).`);
  const amount = i.amount as number;
  if (amount > balanceCents) throw new ApiError(422, 'payment_exceeds_balance', `Pagamento maior que o saldo (${brl(balanceCents)}). Nada foi registrado.`, { details: { balance: fromCents(balanceCents) } });
  const id = await pc.id('payment');
  const after = balanceCents - amount;
  const row = { id, user_id: pc.userId, debt_id: p.id, amount: fromCents(amount), paid_on: i.paid_on ?? pc.now.toISOString().slice(0, 10), note: i.note ?? null, source: 'muse' };
  const undo: UndoOp[] = [{ op: 'delete', table: 'debt_payments', id }, ...(after === 0 ? [{ op: 'update' as const, table: 'debts', id: p.id, set: { status: 'open' } }] : [])];
  return {
    action: 'debts.pay', summary: `Pagamento de ${brl(amount)} em “${debt.creditor}” (saldo ${brl(balanceCents)} → ${brl(after)})`, entityType: 'debt_payment', entityId: dryId(pc, id),
    before: { paid: fromCents(paidCents), balance: fromCents(balanceCents) }, preview: { ...stripOwner(row), balance_after: fromCents(after), settles_debt: after === 0 }, destructive: false, undo,
    apply: async () => ({ entityId: id, after: { ...stripOwner(await insertOnce(pc.db, 'debt_payments', row)), balance_after: fromCents(after), debt_status: after === 0 ? 'paid' : 'open' } }),
  };
}

/* ------------------------------ metas e projetos ------------------------------ */
const GoalCreate = z.strictObject({ title: z.string().trim().min(1).max(160), target: z.number().positive().optional(), current: z.number().min(0).optional(), unit: z.string().max(20).optional(), due_date: DateOnly.optional(), metric: z.string().max(80).optional() });
const GoalPatch = z.strictObject({ current: z.number().min(0), target: z.number().positive().nullable(), status: z.enum(['active', 'achieved', 'paused', 'dropped']), due_date: DateOnly.nullable(), unit: z.string().max(20).nullable() })
  .partial().refine((o) => Object.keys(o).length > 0, 'informe ao menos um campo');
const ProjectUpdate = z.strictObject({ note: z.string().trim().min(1).max(2000), progress: z.number().int().min(0).max(100).optional(), status: z.enum(['planning', 'active', 'paused', 'done']).optional() });

async function goalsCreate(pc: PlanCtx, i: Row): Promise<Plan> {
  const id = await pc.id('goal');
  const row = { id, user_id: pc.userId, title: i.title, target: i.target ?? null, current: i.current ?? 0, unit: i.unit ?? null, due_date: i.due_date ?? null, metric: i.metric ?? null };
  return {
    action: 'goals.create', summary: `Criar meta “${row.title}”${row.target ? ` (alvo ${row.target}${row.unit ? ` ${row.unit}` : ''})` : ''}`, entityType: 'goal', entityId: dryId(pc, id), before: null, preview: stripOwner(row), destructive: false,
    undo: [{ op: 'delete', table: 'goals', id }], apply: async () => ({ entityId: id, after: stripOwner(await insertOnce(pc.db, 'goals', row)) }),
  };
}

async function goalsUpdate(pc: PlanCtx, i: Row, p: Record<string, string>): Promise<Plan> {
  const g = await getOwned(pc.db, 'goals', p.id, pc.userId, 'Meta', false);
  const set: Row = { ...i };
  const target = 'target' in i ? (i.target as number | null) : (g.target as number | null);
  if ('current' in i && !('status' in i) && target && (i.current as number) >= target && g.status === 'active') set.status = 'achieved';
  const keys = Object.keys(set);
  const before = pick(g, keys);
  return {
    action: 'goals.update', summary: `Atualizar meta “${g.title}”: ${keys.map((k) => `${k}=${set[k]}`).join(', ')}`, entityType: 'goal', entityId: p.id, before, preview: { ...before, ...set }, destructive: false,
    undo: [{ op: 'update', table: 'goals', id: p.id, set: before }], apply: async () => ({ entityId: p.id, after: stripOwner(await updateOwned(pc.db, 'goals', p.id, pc.userId, set)) }),
  };
}

async function projectProgress(pc: PlanCtx, i: Row, p: Record<string, string>): Promise<Plan> {
  const proj = await getOwned(pc.db, 'projects', p.id, pc.userId, 'Projeto');
  const id = await pc.id('project_update');
  const row = { id, user_id: pc.userId, project_id: p.id, note: i.note, progress: i.progress ?? null, source: 'muse' };
  const changeStatus = i.status && i.status !== proj.status;
  const undo: UndoOp[] = [{ op: 'delete', table: 'project_updates', id }, ...(changeStatus ? [{ op: 'update' as const, table: 'projects', id: p.id, set: { status: proj.status } }] : [])];
  return {
    action: 'projects.progress', summary: `Registrar andamento em “${proj.name}”${i.progress != null ? ` (${i.progress}%)` : ''}${changeStatus ? ` e mudar status para ${i.status}` : ''}`, entityType: 'project_update', entityId: dryId(pc, id),
    before: { status: proj.status }, preview: { ...stripOwner(row), new_status: changeStatus ? i.status : undefined }, destructive: false, undo,
    apply: async () => {
      const saved = stripOwner(await insertOnce(pc.db, 'project_updates', row));
      if (changeStatus) {
        try {
          await updateOwned(pc.db, 'projects', p.id, pc.userId, { status: i.status });
        } catch {
          // O andamento já foi gravado: o resultado é parcial e precisa ser tratado como desconhecido.
          throw new ApiError(503, 'partial_outcome', 'O andamento foi registrado, mas a mudança de status não foi confirmada.', { retryable: true, outcomeUnknown: true });
        }
      }
      return { entityId: id, after: saved };
    },
  };
}

/* ------------------------------ registro ------------------------------ */
const def = (method: ActionDef['method'], path: string, action: string, summary: string, schema: z.ZodType | null, destructive: boolean, build: ActionDef['build']): ActionDef =>
  ({ method, path, action, summary, schema, destructive, build });

export const WRITE_ACTIONS: ActionDef[] = [
  def('POST', '/v1/tasks', 'tasks.create', 'Criar tarefa', TaskCreate, false, tasksCreate),
  def('POST', '/v1/tasks/bulk', 'tasks.bulk', 'Alterar várias tarefas de uma vez (exige confirmação)', TaskBulk, true, tasksBulk),
  def('PATCH', '/v1/tasks/{id}', 'tasks.update', 'Editar tarefa', TaskPatch, false, tasksUpdate),
  def('POST', '/v1/tasks/{id}/complete', 'tasks.complete', 'Concluir tarefa', null, false, tasksComplete),
  def('DELETE', '/v1/tasks/{id}', 'tasks.delete', 'Excluir tarefa (exige confirmação)', null, true, tasksDelete),
  def('POST', '/v1/events', 'events.create', 'Criar evento na agenda', EventCreate, false, eventsCreate),
  def('DELETE', '/v1/events/{id}', 'events.delete', 'Excluir evento (exige confirmação)', null, true, eventsDelete),
  def('POST', '/v1/reminders', 'reminders.create', 'Criar lembrete', ReminderCreate, false, remindersCreate),
  def('POST', '/v1/notes', 'notes.create', 'Salvar nota no Meu Cérebro', NoteCreate, false, notesCreate),
  def('PATCH', '/v1/notes/{id}', 'notes.update', 'Editar ou acrescentar à nota', NotePatch, false, notesUpdate),
  def('DELETE', '/v1/notes/{id}', 'notes.delete', 'Excluir nota (exige confirmação)', null, true, notesDelete),
  def('POST', '/v1/memories', 'memories.create', 'Guardar informação em Meu Cérebro (memória)', MemoryCreate, false, memoriesCreate),
  def('POST', '/v1/expenses', 'expenses.create', 'Registrar despesa', ExpenseCreate, false, expensesCreate),
  def('POST', '/v1/debts', 'debts.create', 'Registrar dívida', DebtCreate, false, debtsCreate),
  def('POST', '/v1/debts/{id}/payments', 'debts.pay', 'Registrar pagamento de dívida', DebtPay, false, debtsPay),
  def('POST', '/v1/goals', 'goals.create', 'Criar meta', GoalCreate, false, goalsCreate),
  def('PATCH', '/v1/goals/{id}', 'goals.update', 'Atualizar meta', GoalPatch, false, goalsUpdate),
  def('POST', '/v1/projects/{id}/updates', 'projects.progress', 'Registrar andamento de projeto', ProjectUpdate, false, projectProgress),
];
