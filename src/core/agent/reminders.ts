/** Avisos de compromissos recorrentes: cada entrega agenda o aviso da ocorrência seguinte. */
import type { Repo } from '../data/repo.ts';
import type { CalendarEvent, Reminder } from '../types.ts';
import { addDaysLocal, localDateKey, localDateOf, zonedParts, zonedToUtc } from '../time.ts';
import { nextOccurrence } from './recurrence.ts';

/** Início da primeira ocorrência que satisfaz `ok`, procurando a partir do dia de `from`. */
function findOccurrence(ev: CalendarEvent, from: Date, tz: string, ok: (start: Date) => boolean): Date | null {
  if (!ev.recurrence) return null;
  const start = new Date(ev.start_at);
  const anchor = localDateOf(start, tz);
  const { hour, minute } = zonedParts(start, tz);
  const skip = new Set(ev.recurrence_exdates ?? []);
  let day = addDaysLocal(localDateOf(from, tz), -1);
  for (let i = 0; i < 500; i++) {
    const next = nextOccurrence(ev.recurrence, anchor, day);
    if (!next) return null;
    const at = zonedToUtc(next.year, next.month, next.day, hour, minute, tz);
    if (!skip.has(localDateKey(next)) && ok(at)) return at;
    day = next;
  }
  return null;
}

/** Quantos minutos `remindAt` antecede a ocorrência a que se refere. */
export function minutesBeforeOccurrence(ev: CalendarEvent, remindAt: Date, tz: string): number | null {
  const start = findOccurrence(ev, remindAt, tz, (s) => s >= remindAt);
  return start ? Math.round((start.getTime() - remindAt.getTime()) / 60_000) : null;
}

/** Horário do próximo aviso, sempre depois de `after`. */
export function nextEventReminder(ev: CalendarEvent, minutesBefore: number, after: Date, tz: string): Date | null {
  if (ev.deleted_at) return null;
  const lead = minutesBefore * 60_000;
  const start = findOccurrence(ev, after, tz, (s) => s.getTime() - lead > after.getTime());
  return start ? new Date(start.getTime() - lead) : null;
}

/** Depois de entregar um aviso, agenda o da próxima ocorrência. Pode ser chamada mais de uma vez sem duplicar. */
export async function scheduleNextEventReminder(repo: Repo, r: Pick<Reminder, 'entity_type' | 'entity_id' | 'title' | 'body' | 'remind_at' | 'minutes_before'>, now: Date, tz: string): Promise<void> {
  if (r.entity_type !== 'event' || !r.entity_id) return;
  const ev = await repo.table('calendar_events').get(r.entity_id);
  if (!ev?.recurrence || ev.deleted_at) return;
  const minutes = r.minutes_before ?? minutesBeforeOccurrence(ev, new Date(r.remind_at), tz);
  if (minutes === null) return;
  const next = nextEventReminder(ev, minutes, now, tz);
  if (!next) return;
  const t = repo.table('reminders');
  const pending = await t.list({ eq: { entity_id: ev.id, status: 'pending' } });
  if (pending.some((p) => p.minutes_before === minutes || p.remind_at === next.toISOString())) return;
  await t.insert({ entity_type: 'event', entity_id: ev.id, title: ev.title, body: r.body, remind_at: next.toISOString(), minutes_before: minutes, status: 'pending', attempts: 0 });
}
