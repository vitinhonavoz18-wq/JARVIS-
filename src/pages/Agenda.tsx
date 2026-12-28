import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ChevronLeft, ChevronRight, Plus, CalendarDays, MapPin, Repeat, Users, Bell } from 'lucide-react';
import type { CalendarEvent, Task } from '@/core/types.ts';
import { useApp, useDerived, useRows } from '@/lib/app.tsx';
import { useNow } from '@/lib/hooks.ts';
import { loadEventsInRange, type EventInstance } from '@/core/agent/insights.ts';
import { addDaysLocal, dayRangeUtc, localDateKey, localDateOf, MONTHS_PT, WEEKDAYS_SHORT_PT, weekdayOfLocal, formatTimeSpoken, formatRelativeDay, zonedParts, toLocalIso, type LocalDate, formatWhen } from '@/core/time.ts';
import { describeRule } from '@/core/agent/recurrence.ts';
import { Button, Card, EmptyState, PageHeader, Segmented, Spinner, Badge, Input } from '@/components/ui/index.tsx';
import { EventDialog, TaskDialog } from '@/components/forms.tsx';
import { useJarvis } from '@/lib/jarvis.tsx';
import { executeCall } from '@/core/agent/agent.ts';
import { cn } from '@/lib/cn.ts';

type View = 'day' | 'week' | 'month' | 'upcoming';

export default function Agenda() {
  const app = useApp();
  const tz = app.prefs.timezone;
  const now = useNow(60_000);
  const today = localDateOf(now, tz);
  const [view, setView] = useState<View>('week');
  const [cursor, setCursor] = useState<LocalDate>(today);
  const [editing, setEditing] = useState<CalendarEvent | null>(null);
  const [creating, setCreating] = useState<string | null>(null);
  const [editingTask, setEditingTask] = useState<Task | null>(null);
  const [params, setParams] = useSearchParams();
  const { toast } = useJarvis();

  const { from, to } = useMemo(() => {
    if (view === 'day') return { from: cursor, to: cursor };
    if (view === 'week') {
      const wd = weekdayOfLocal(cursor);
      const f = addDaysLocal(cursor, -((wd + 6) % 7));
      return { from: f, to: addDaysLocal(f, 6) };
    }
    if (view === 'month') {
      const first = { year: cursor.year, month: cursor.month, day: 1 };
      const f = addDaysLocal(first, -((weekdayOfLocal(first) + 6) % 7));
      return { from: f, to: addDaysLocal(f, 41) };
    }
    return { from: today, to: addDaysLocal(today, 30) };
  }, [view, cursor, today]);

  const events = useDerived(['events', localDateKey(from), localDateKey(to), app.version], (repo) => loadEventsInRange(repo, from, to, tz));
  const tasks = useRows('tasks', { isNull: ['deleted_at'], gte: { due_at: dayRangeUtc(from, tz).start.toISOString() }, lt: { due_at: dayRangeUtc(to, tz).end.toISOString() } });
  useEffect(() => {
    if (params.get('novo') === '1') {
      setCreating(localDateKey(localDateOf(new Date(), tz)));
      params.delete('novo');
      setParams(params, { replace: true });
    }
  }, [params, setParams, tz]);

  useEffect(() => {
    const id = params.get('id');
    if (!id) return;
    app.repo.table('calendar_events').get(id).then((ev) => {
      if (ev && !ev.deleted_at) {
        setCursor(localDateOf(new Date(ev.start_at), tz));
        setEditing(ev);
      } else toast({ title: 'Compromisso não encontrado', body: 'Ele pode ter sido removido da agenda.', tone: 'info' });
    }).catch(() => toast({ title: 'Não foi possível abrir o compromisso', tone: 'error' }));
    params.delete('id');
    setParams(params, { replace: true });
  }, [params, setParams, app.repo, tz, toast]);

  const shift = (dir: number) => {
    if (view === 'day') setCursor(addDaysLocal(cursor, dir));
    else if (view === 'week') setCursor(addDaysLocal(cursor, dir * 7));
    else if (view === 'month') {
      const m = cursor.month + dir;
      setCursor({ year: cursor.year + Math.floor((m - 1) / 12), month: ((m - 1 + 12) % 12) + 1, day: 1 });
    }
  };

  const byDay = (d: LocalDate) => {
    const key = localDateKey(d);
    const { start, end } = dayRangeUtc(d, tz);
    return {
      // Inclui o que começou antes e ainda ocupa este dia (vários dias ou virada da meia-noite).
      events: (events.data ?? []).filter((e) => (e.start >= start && e.start < end) || (e.start < start && e.end > start)),
      tasks: (tasks.data ?? []).filter((t) => t.due_at && localDateKey(localDateOf(new Date(t.due_at), tz)) === key && t.status !== 'cancelled'),
    };
  };

  const title =
    view === 'month' ? `${MONTHS_PT[cursor.month - 1]} ${cursor.year}` :
    view === 'week' ? `${from.day}/${from.month} – ${to.day}/${to.month}` :
    view === 'day' ? formatRelativeDay(dayRangeUtc(cursor, tz).start.toISOString(), now, tz) : 'Próximos 30 dias';

  return (
    <div>
      <PageHeader title="Agenda" subtitle="Seus compromissos, tarefas com horário e lembretes." actions={<Button onClick={() => setCreating(localDateKey(cursor))}><Plus className="h-4 w-4" /> Novo compromisso</Button>} />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Segmented value={view} onChange={setView} options={[{ value: 'day', label: 'Dia' }, { value: 'week', label: 'Semana' }, { value: 'month', label: 'Mês' }, { value: 'upcoming', label: 'Linha do tempo' }]} />
        {view !== 'upcoming' && (
          <div className="flex items-center gap-1">
            <Button variant="ghost" size="icon" onClick={() => shift(-1)} aria-label="Anterior"><ChevronLeft className="h-4 w-4" /></Button>
            <Button variant="outline" size="sm" onClick={() => setCursor(today)}>Hoje</Button>
            <Button variant="ghost" size="icon" onClick={() => shift(1)} aria-label="Próximo"><ChevronRight className="h-4 w-4" /></Button>
          </div>
        )}
        <h2 className="font-display text-lg capitalize">{title}</h2>
      </div>

      {events.isLoading ? (
        <div className="grid place-items-center py-20"><Spinner /></div>
      ) : view === 'month' ? (
        <Card className="overflow-hidden">
          <div className="grid grid-cols-7 border-b border-line">
            {[1, 2, 3, 4, 5, 6, 0].map((d) => <div key={d} className="label-tech px-2 py-2 text-center">{WEEKDAYS_SHORT_PT[d]}</div>)}
          </div>
          <div className="grid grid-cols-7">
            {Array.from({ length: 42 }, (_, i) => addDaysLocal(from, i)).map((d) => {
              const { events: ev, tasks: tk } = byDay(d);
              const isToday = localDateKey(d) === localDateKey(today);
              return (
                <button key={localDateKey(d)} onClick={() => { setCursor(d); setView('day'); }} className={cn('min-h-[84px] border-b border-r border-line p-1.5 text-left align-top hover:bg-white/[0.03] cursor-pointer', d.month !== cursor.month && 'opacity-40')}>
                  <span className={cn('inline-grid h-6 w-6 place-items-center rounded-full text-xs', isToday && 'bg-cyan text-void font-semibold')}>{d.day}</span>
                  <div className="mt-1 space-y-0.5">
                    {ev.slice(0, 2).map((e) => <p key={e.key} className="truncate rounded bg-cyan/15 px-1 text-[10px] text-cyan">{e.event.title}</p>)}
                    {tk.slice(0, 1).map((t) => <p key={t.id} className="truncate rounded bg-violet/15 px-1 text-[10px] text-violet">{t.title}</p>)}
                    {ev.length + tk.length > Math.min(2, ev.length) + Math.min(1, tk.length) && <p className="text-[10px] text-muted">+{ev.length + tk.length - Math.min(2, ev.length) - Math.min(1, tk.length)}</p>}
                  </div>
                </button>
              );
            })}
          </div>
        </Card>
      ) : view === 'week' ? (
        <div className="grid gap-3 md:grid-cols-7">
          {Array.from({ length: 7 }, (_, i) => addDaysLocal(from, i)).map((d) => {
            const { events: ev, tasks: tk } = byDay(d);
            const isToday = localDateKey(d) === localDateKey(today);
            return (
              <Card key={localDateKey(d)} className={cn('p-3 min-h-[140px]', isToday && 'border-cyan/40')}>
                <button onClick={() => { setCursor(d); setView('day'); }} className="mb-2 flex w-full items-baseline justify-between cursor-pointer">
                  <span className="label-tech">{WEEKDAYS_SHORT_PT[weekdayOfLocal(d)]}</span>
                  <span className={cn('font-display text-lg', isToday && 'text-cyan')}>{d.day}</span>
                </button>
                <div className="space-y-1.5">
                  {ev.map((e) => <EventChip key={e.key} inst={e} tz={tz} day={d} onClick={() => setEditing(e.event)} />)}
                  {tk.map((t) => (
                    <button key={t.id} onClick={() => setEditingTask(t)} className={cn('block w-full truncate rounded-lg border border-violet/25 bg-violet/10 px-2 py-1 text-left text-xs cursor-pointer', t.status === 'done' && 'line-through opacity-60')}>
                      {!t.all_day && t.due_at && <span className="font-mono text-[10px] text-violet">{formatTimeSpoken(t.due_at, tz)} </span>}{t.title}
                    </button>
                  ))}
                  {!ev.length && !tk.length && <button onClick={() => setCreating(localDateKey(d))} className="w-full rounded-lg border border-dashed border-line py-2 text-[11px] text-muted hover:text-cyan cursor-pointer">+ adicionar</button>}
                </div>
              </Card>
            );
          })}
        </div>
      ) : view === 'day' ? (
        <DayView day={cursor} data={byDay(cursor)} tz={tz} now={now} onEvent={setEditing} onTask={setEditingTask} onCreate={() => setCreating(localDateKey(cursor))} />
      ) : (
        <Upcoming events={events.data ?? []} tasks={(tasks.data ?? []).filter((t) => t.status !== 'done')} tz={tz} now={now} onEvent={setEditing} onTask={setEditingTask} />
      )}

      <Reminders now={now} tz={tz} />

      <EventDialog open={creating !== null} onOpenChange={(v) => !v && setCreating(null)} defaultDate={creating ?? undefined} />
      <EventDialog open={Boolean(editing)} onOpenChange={(v) => !v && setEditing(null)} event={editing} />
      <TaskDialog open={Boolean(editingTask)} onOpenChange={(v) => !v && setEditingTask(null)} task={editingTask} />
    </div>
  );
}

function EventChip({ inst, tz, day, onClick }: { inst: EventInstance; tz: string; day?: LocalDate; onClick: () => void }) {
  const continues = day && inst.start < dayRangeUtc(day, tz).start;
  return (
    <button onClick={onClick} className="block w-full rounded-lg border border-cyan/25 bg-cyan/10 px-2 py-1 text-left text-xs hover:border-cyan/50 cursor-pointer">
      <span className="font-mono text-[10px] text-cyan">{inst.event.all_day ? 'dia todo' : continues ? `até ${formatTimeSpoken(inst.end, tz)}` : formatTimeSpoken(inst.start, tz)}</span>
      <span className="block truncate">{inst.event.title}</span>
    </button>
  );
}

function DayView({ day, data, tz, now, onEvent, onTask, onCreate }: { day: LocalDate; data: { events: EventInstance[]; tasks: Task[] }; tz: string; now: Date; onEvent: (e: CalendarEvent) => void; onTask: (t: Task) => void; onCreate: () => void }) {
  const isToday = localDateKey(day) === localDateKey(localDateOf(now, tz));
  const nowP = zonedParts(now, tz);
  const dayStart = dayRangeUtc(day, tz).start;
  // O que vem do dia anterior aparece no topo, à meia-noite.
  const hourOf = (at: Date) => (at < dayStart ? 0 : zonedParts(at, tz).hour);
  // A madrugada só ocupa espaço quando há algo nela.
  const firstHour = Math.min(6, isToday ? nowP.hour : 6,
    ...data.events.filter((e) => !e.event.all_day).map((e) => hourOf(e.start)),
    ...data.tasks.filter((t) => t.due_at && !t.all_day).map((t) => hourOf(new Date(t.due_at!))));
  const hours = Array.from({ length: 24 - firstHour }, (_, i) => i + firstHour);
  const allDay = data.events.filter((e) => e.event.all_day);
  return (
    <Card className="p-4">
      {allDay.length > 0 && (
        <div className="mb-3 flex flex-wrap gap-2">{allDay.map((e) => <button key={e.key} onClick={() => onEvent(e.event)} className="py-1 cursor-pointer"><Badge tone="cyan">{e.event.title} · dia todo</Badge></button>)}</div>
      )}
      {!data.events.length && !data.tasks.length && (
        <EmptyState icon={<CalendarDays className="h-5 w-5" />} title="Dia livre" text="Nenhum compromisso ou tarefa registrado para este dia." action={<Button variant="soft" onClick={onCreate}><Plus className="h-4 w-4" /> Adicionar</Button>} />
      )}
      <div className="relative">
        {hours.map((h) => {
          const evs = data.events.filter((e) => !e.event.all_day && hourOf(e.start) === h);
          const tks = data.tasks.filter((t) => t.due_at && !t.all_day && zonedParts(new Date(t.due_at), tz).hour === h);
          return (
            <div key={h} className="relative flex min-h-[48px] border-t border-line/60">
              <span className="w-14 shrink-0 pt-1 font-mono text-[11px] text-muted">{String(h).padStart(2, '0')}:00</span>
              <div className="flex-1 space-y-1 py-1">
                {evs.map((e) => (
                  <button key={e.key} onClick={() => onEvent(e.event)} className="block w-full rounded-xl border border-cyan/30 bg-cyan/10 px-3 py-2 text-left hover:border-cyan/60 cursor-pointer">
                    <p className="text-sm font-medium">{e.event.title}</p>
                    <p className="flex flex-wrap gap-x-3 text-xs text-muted">
                      <span>{formatTimeSpoken(e.start, tz)}–{formatTimeSpoken(e.end, tz)}</span>
                      {e.event.location && <span className="inline-flex items-center gap-1"><MapPin className="h-3 w-3" />{e.event.location}</span>}
                      {e.event.participants.length > 0 && <span className="inline-flex items-center gap-1"><Users className="h-3 w-3" />{e.event.participants.join(', ')}</span>}
                      {e.event.recurrence && <span className="inline-flex items-center gap-1"><Repeat className="h-3 w-3" />{describeRule(e.event.recurrence)}</span>}
                    </p>
                  </button>
                ))}
                {tks.map((t) => (
                  <button key={t.id} onClick={() => onTask(t)} className={cn('block w-full rounded-xl border border-violet/30 bg-violet/10 px-3 py-1.5 text-left text-sm cursor-pointer', t.status === 'done' && 'line-through opacity-60')}>
                    <span className="font-mono text-[11px] text-violet">{formatTimeSpoken(t.due_at!, tz)}</span> {t.title}
                  </button>
                ))}
              </div>
              {isToday && nowP.hour === h && (
                <div className="pointer-events-none absolute left-12 right-0 h-px bg-danger shadow-[0_0_8px_var(--color-danger)]" style={{ top: `${(nowP.minute / 60) * 100}%` }} aria-hidden />
              )}
            </div>
          );
        })}
      </div>
      {data.tasks.some((t) => t.all_day) && (
        <div className="mt-3 border-t border-line pt-3">
          <p className="label-tech mb-2">Tarefas do dia (sem horário)</p>
          {data.tasks.filter((t) => t.all_day).map((t) => <button key={t.id} onClick={() => onTask(t)} className="block text-sm hover:text-cyan cursor-pointer">• {t.title}</button>)}
        </div>
      )}
    </Card>
  );
}

function Upcoming({ events, tasks, tz, now, onEvent, onTask }: { events: EventInstance[]; tasks: Task[]; tz: string; now: Date; onEvent: (e: CalendarEvent) => void; onTask: (t: Task) => void }) {
  const items = [
    ...events.filter((e) => e.end >= now).map((e) => ({ key: e.key, at: e.start, el: <EventChip inst={e} tz={tz} onClick={() => onEvent(e.event)} /> })),
    ...tasks.filter((t) => t.due_at && new Date(t.due_at) >= (t.all_day ? dayRangeUtc(localDateOf(now, tz), tz).start : now)).map((t) => ({ key: t.id, at: new Date(t.due_at!), el: <button onClick={() => onTask(t)} className="block w-full rounded-lg border border-violet/25 bg-violet/10 px-2 py-1 text-left text-xs cursor-pointer">{t.all_day ? '' : <span className="font-mono text-[10px] text-violet">{formatTimeSpoken(t.due_at!, tz)} </span>}{t.title}</button> })),
  ].sort((a, b) => a.at.getTime() - b.at.getTime());
  if (!items.length) return <Card><EmptyState icon={<CalendarDays className="h-5 w-5" />} title="Nada nos próximos 30 dias" text="Seus próximos compromissos aparecerão aqui." /></Card>;
  const groups = new Map<string, typeof items>();
  for (const it of items) {
    const k = toLocalIso(it.at, tz).slice(0, 10);
    groups.set(k, [...(groups.get(k) ?? []), it]);
  }
  return (
    <div className="space-y-4">
      {[...groups.entries()].map(([k, list]) => (
        <div key={k} className="grid gap-2 md:grid-cols-[160px_1fr]">
          <p className="pt-1 text-sm capitalize text-muted">{formatRelativeDay(list[0].at, now, tz)}</p>
          <div className="space-y-1.5">{list.map((i) => <div key={i.key}>{i.el}</div>)}</div>
        </div>
      ))}
    </div>
  );
}

function Reminders({ now, tz }: { now: Date; tz: string }) {
  const app = useApp();
  const { toast } = useJarvis();
  const pending = useRows('reminders', { eq: { status: 'pending' }, order: [{ field: 'remind_at' }] });
  const missed = useRows('reminders', { eq: { status: 'failed' }, order: [{ field: 'remind_at', asc: false }], limit: 5 });
  const [title, setTitle] = useState('');
  const [at, setAt] = useState('');
  const [busy, setBusy] = useState(false);

  async function save(id?: string) {
    if (busy || (id && !window.confirm('Cancelar este lembrete?'))) return;
    setBusy(true);
    try {
      const result = await executeCall(app.toolCtx('manual'), id
        ? { tool: 'cancel_reminder', input: { reminder_id: id } }
        : { tool: 'create_reminder', input: { title: title.trim(), at } },
        { bypassConfirm: Boolean(id) });
      toast({ title: result.message, tone: result.ok ? 'success' : 'error' });
      if (result.ok && !id) {
        setTitle('');
        setAt('');
      }
    } catch {
      toast({ title: 'Não foi possível salvar o lembrete.', tone: 'error' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="mt-6 p-4">
      <h2 className="label-tech flex items-center gap-2"><Bell className="h-4 w-4" /> Lembretes</h2>
      <p className="my-3 text-xs text-muted">Horários em {tz}. {app.mode === 'local' && 'Mantenha o app aberto para receber os avisos.'}</p>
      <form className="grid gap-2 md:grid-cols-[1fr_auto_auto]" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <Input aria-label="Título do lembrete" placeholder="Do que precisa se lembrar?" required maxLength={200}
          value={title} disabled={busy} onChange={(e) => setTitle(e.target.value)} />
        <Input className="min-w-0" aria-label="Horário do lembrete" type="datetime-local" required min={toLocalIso(now, tz)}
          value={at} disabled={busy} onChange={(e) => setAt(e.target.value)} />
        <Button disabled={busy || !title.trim() || !at}>Agendar lembrete</Button>
      </form>
      {pending.isError || missed.isError ? <p role="alert">Erro ao buscar lembretes.</p> : null}
      <ul className="mt-3 divide-y divide-line">
        {[...(pending.data ?? []), ...(missed.data ?? [])].map((r) => (
          <li key={r.id} className="flex items-center justify-between gap-2 py-3 text-sm">
            <div className="min-w-0">
              <p className="break-words">{r.title}</p>
              <p className="text-xs text-muted">{r.status === 'failed' && 'Não entregue · '}{formatWhen(r.remind_at, false, now, tz)}</p>
            </div>
            {r.status === 'pending'
              ? <Button size="sm" variant="ghost" disabled={busy} aria-label={'Cancelar lembrete ' + r.title} onClick={() => save(r.id)}>Cancelar</Button>
              : <Button size="sm" variant="soft" disabled={busy || Boolean(title.trim())} onClick={() => {
                  setTitle(r.title);
                  setAt(toLocalIso(new Date(Date.now() + 15 * 60000), tz));
                }}>Usar título</Button>}
          </li>
        ))}
      </ul>
    </Card>
  );
}
