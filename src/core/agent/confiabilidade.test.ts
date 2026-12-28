import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryRepo } from '../data/memoryRepo.ts';
import { eventEndFrom, toLocalIso } from '../time.ts';
import type { CalendarEvent, Task } from '../types.ts';
import { executeCall } from './agent.ts';
import { loadEventsInRange } from './insights.ts';
import { expandOccurrences, nextOccurrence } from './recurrence.ts';
import { scheduleNextEventReminder } from './reminders.ts';
import { setEventReminder, type ToolContext } from './tools.ts';

// Quinta-feira, 19/11/2026, 10:00 em America/Bahia (UTC-3)
const NOW = new Date('2026-11-19T13:00:00.000Z');
const TZ = 'America/Bahia';
let repo: MemoryRepo;
let ctx: ToolContext;

const at = (now: Date): ToolContext => ({
  repo, now, tz: TZ, source: 'manual',
  prefs: { display_name: 'Franklin', assistant_name: 'JARVIS', default_reminder_minutes: 15, memory_enabled: true, memory_categories: [], timezone: TZ },
});
const run = async <T,>(tool: string, input: Record<string, unknown>, c = ctx) => {
  const r = await executeCall(c, { tool, input }, { bypassConfirm: true });
  expect(r.ok, r.message).toBe(true);
  return r.data as T;
};
const local = (iso: string | null) => (iso ? toLocalIso(iso, TZ) : null);
const reminders = (status?: 'pending' | 'cancelled') => repo.table('reminders').list(status ? { eq: { status } } : {});

beforeEach(() => {
  repo = new MemoryRepo('user-a');
  ctx = at(NOW);
});

describe('remarcar itens de dia inteiro', () => {
  it('tarefa de dia inteiro continua de dia inteiro ao mudar só a data', async () => {
    const t = await run<Task>('create_task', { title: 'Pagar conta', due: '2026-11-19' });
    const moved = await run<Task>('reschedule_task', { task_id: t.id, new_date: '2026-11-20' });
    expect(moved.all_day).toBe(true);
    expect(local(moved.due_at)).toBe('2026-11-20T00:00');
    const timed = await run<Task>('reschedule_task', { task_id: t.id, new_time: '15:30' });
    expect(timed.all_day).toBe(false);
    expect(local(timed.due_at)).toBe('2026-11-20T15:30');
  });

  it('compromisso de dia inteiro continua de dia inteiro; ao ganhar horário passa a durar 1 hora', async () => {
    const e = await run<CalendarEvent>('create_event', { title: 'Feira', start: '2026-11-21', all_day: true });
    const moved = await run<CalendarEvent>('update_event', { event_id: e.id, new_date: '2026-11-22' });
    expect(moved.all_day).toBe(true);
    const timed = await run<CalendarEvent>('update_event', { event_id: e.id, new_time: '14:00' });
    expect(timed.all_day).toBe(false);
    expect([local(timed.start_at), local(timed.end_at)]).toEqual(['2026-11-22T14:00', '2026-11-22T15:00']);
  });
});

describe('lembretes acompanham o item', () => {
  it('tirar a data, concluir ou cancelar a tarefa cancela o aviso', async () => {
    for (const patch of [{ due: null }, { status: 'done' }, { status: 'cancelled' }]) {
      const t = await run<Task>('create_task', { title: `Ligar ${JSON.stringify(patch)}`, due: '2026-11-20T09:00', remind_minutes_before: 30 });
      await run('update_task', { task_id: t.id, ...patch });
      expect((await repo.table('reminders').list({ eq: { entity_id: t.id } })).map((r) => r.status)).toEqual(['cancelled']);
    }
  });

  it('concluir tarefa recorrente pela edição de status gera a próxima ocorrência', async () => {
    const t = await run<Task>('create_task', { title: 'Treinar', due: '2026-11-19T18:00', recurrence: 'FREQ=DAILY' });
    await run('update_task', { task_id: t.id, status: 'done' });
    const open = await repo.table('tasks').list({ eq: { status: 'todo' } });
    expect(open.map((x) => local(x.due_at))).toEqual(['2026-11-20T18:00']);
  });
});

describe('tarefas recorrentes atrasadas', () => {
  it('a próxima ocorrência não nasce no passado nem dispara aviso vencido', async () => {
    const t = await run<Task>('create_task', { title: 'Tomar remédio', due: '2026-11-19T18:00', recurrence: 'FREQ=DAILY', remind_minutes_before: 10 });
    const later = at(new Date('2026-11-24T13:00:00.000Z')); // terça, 24/11, 10h
    await run('complete_task', { task_id: t.id }, later);
    const [next] = await repo.table('tasks').list({ eq: { status: 'todo' } });
    expect(local(next.due_at)).toBe('2026-11-24T18:00');
    expect((await reminders('pending')).map((r) => local(r.remind_at))).toEqual(['2026-11-24T17:50']);
  });
});

describe('repetição mensal nos dias 29, 30 e 31', () => {
  const d = (year: number, month: number, day: number) => ({ year, month, day });
  it('usa o último dia quando o mês é mais curto e volta ao dia original depois', () => {
    expect(nextOccurrence('FREQ=MONTHLY', d(2027, 1, 31), d(2027, 1, 31))).toEqual(d(2027, 2, 28));
    expect(expandOccurrences('FREQ=MONTHLY', d(2027, 1, 31), d(2027, 1, 1), d(2027, 5, 31))).toEqual([d(2027, 1, 31), d(2027, 2, 28), d(2027, 3, 31), d(2027, 4, 30), d(2027, 5, 31)]);
  });
  it('a série de tarefas não “escorrega” para o dia 28', async () => {
    ctx = at(new Date('2027-01-31T12:00:00.000Z'));
    const first = await run<Task>('create_task', { title: 'Aluguel', due: '2027-01-31', recurrence: 'FREQ=MONTHLY' });
    await run('complete_task', { task_id: first.id });
    const [feb] = await repo.table('tasks').list({ eq: { status: 'todo' } });
    expect(local(feb.due_at)).toBe('2027-02-28T00:00');
    await run('complete_task', { task_id: feb.id });
    const [mar] = await repo.table('tasks').list({ eq: { status: 'todo' } });
    expect(local(mar.due_at)).toBe('2027-03-31T00:00');
  });
});

describe('compromissos que atravessam a meia-noite', () => {
  it('a ocorrência recorrente iniciada ontem aparece hoje', async () => {
    await run('create_event', { title: 'Plantão', start: '2026-11-16T22:00', end: '2026-11-17T06:00', recurrence: 'FREQ=DAILY' });
    const day = { year: 2026, month: 11, day: 19 };
    const items = await loadEventsInRange(repo, day, day, TZ);
    expect(items.map((i) => local(i.start.toISOString()))).toEqual(['2026-11-18T22:00', '2026-11-19T22:00']);
  });
});

describe('avisos de compromissos recorrentes', () => {
  const weekly = () => run<CalendarEvent>('create_event', { title: 'Reunião', start: '2026-11-23T09:00', recurrence: 'FREQ=WEEKLY;BYDAY=MO', remind_minutes_before: 15 });
  const pending = async () => (await reminders('pending')).map((r) => local(r.remind_at)).sort();
  /** Simula a entrega feita pelo servidor (ou pelo app no Modo Local). */
  const deliver = async (when: string) => {
    const [r] = await reminders('pending');
    await repo.table('reminders').update(r.id, { status: 'sent' });
    await scheduleNextEventReminder(repo, r, new Date(when), TZ);
    await scheduleNextEventReminder(repo, r, new Date(when), TZ); // repetição não duplica
  };

  it('avisa em todas as semanas, não só na primeira', async () => {
    await weekly();
    expect(await pending()).toEqual(['2026-11-23T08:45']);
    await deliver('2026-11-23T11:45:00Z');
    expect(await pending()).toEqual(['2026-11-30T08:45']);
    // Mesmo entregue com atraso (silêncio noturno, aparelho sem rede), a antecedência não se perde.
    await deliver('2026-11-30T15:00:00Z');
    expect(await pending()).toEqual(['2026-12-07T08:45']);
  });

  it('para de avisar quando o compromisso é removido', async () => {
    const e = await weekly();
    const [r] = await reminders('pending');
    await run('delete_event', { event_id: e.id });
    await scheduleNextEventReminder(repo, r, NOW, TZ);
    expect(await pending()).toEqual([]);
  });

  it('“1 dia antes” em dias seguidos mantém a antecedência de 1 dia', async () => {
    await run('create_event', { title: 'Curso', start: '2026-11-23T09:00', recurrence: 'FREQ=WEEKLY;BYDAY=MO,TU,WE', remind_minutes_before: 1440 });
    expect(await pending()).toEqual(['2026-11-22T09:00']);
    await deliver('2026-11-22T12:00:10Z');
    await deliver('2026-11-23T12:00:10Z');
    expect(await pending()).toEqual(['2026-11-24T09:00']);
  });

  it('mudar uma única ocorrência leva o aviso junto e mantém o da série', async () => {
    const e = await weekly();
    await run('update_event', { event_id: e.id, match: { query: 'Reunião', date: '2026-11-23' }, new_time: '14:00', scope: 'single' });
    expect(await pending()).toEqual(['2026-11-23T13:45', '2026-11-30T08:45']);
  });

  it('compromisso comum não ganha repetição nem coluna extra', async () => {
    await run('create_event', { title: 'Dentista', start: '2026-11-23T09:00', remind_minutes_before: 15 });
    expect((await reminders('pending'))[0].minutes_before).toBeNull();
    await deliver('2026-11-23T11:45:00Z');
    expect(await pending()).toEqual([]);
  });
});

describe('formulário de compromisso', () => {
  it('terminar “antes” de começar é terminar no dia seguinte; vários dias são preservados', () => {
    const end = (...a: [string, string, string, number?]) => local(eventEndFrom(a[0], a[1], a[2], TZ, a[3]).toISOString());
    expect(end('2026-11-20', '09:00', '10:00')).toBe('2026-11-20T10:00');
    expect(end('2026-11-30', '22:00', '02:00')).toBe('2026-12-01T02:00');
    expect(end('2026-11-20', '09:00', '18:00', 2)).toBe('2026-11-22T18:00');
  });

  it('escolher outro lembrete substitui o anterior', async () => {
    const ev = await run<CalendarEvent>('create_event', { title: 'Médico', start: '2026-11-20T09:00', remind_minutes_before: 15 });
    expect(await setEventReminder(ctx, ev, 60)).not.toBeNull();
    expect((await reminders('pending')).map((r) => local(r.remind_at))).toEqual(['2026-11-20T08:00']);
    // Aviso que já teria passado: nada fica agendado e a tela avisa.
    const soon = await run<CalendarEvent>('create_event', { title: 'Ligação', start: '2026-11-19T10:30' });
    expect(await setEventReminder(ctx, soon, 60)).toBeNull();
  });

  it('em compromisso diário, “1 dia antes” guarda a antecedência certa', async () => {
    const ev = await run<CalendarEvent>('create_event', { title: 'Reunião diária', start: '2026-11-10T09:00', recurrence: 'FREQ=DAILY' });
    await setEventReminder(ctx, ev, 1440);
    const [r] = await reminders('pending');
    expect(local(r.remind_at)).toBe('2026-11-20T09:00');
    expect(r.minutes_before).toBe(1440);
  });
});
