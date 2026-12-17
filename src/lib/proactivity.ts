import { loadEventsInRange, overdueTasks } from '@/core/agent/insights.ts';
import type { Repo } from '@/core/data/repo.ts';
import { localDateKey, localDateOf, zonedParts } from '@/core/time.ts';
import { readPref, writePref } from './localStore.ts';

export interface Proactivity {
  level: 'off' | 'important' | 'balanced' | 'advanced';
  quietStart: string;
  quietEnd: string;
}

export function proactivitySettings(userId: string) {
  return readPref<Proactivity>('proactivity:' + userId, { level: 'off', quietStart: '22:00', quietEnd: '07:00' });
}

export function saveProactivity(userId: string, settings: Proactivity) {
  writePref('proactivity:' + userId, settings);
  window.dispatchEvent(new Event('jarvis:proactivity'));
}

function isQuiet(now: Date, timezone: string, settings: Proactivity) {
  const { hour, minute } = zonedParts(now, timezone);
  const hhmm = [hour, minute].map((n) => String(n).padStart(2, '0')).join(':');
  const { quietStart, quietEnd } = settings;
  if (quietStart === quietEnd) return false;
  return quietStart < quietEnd ? hhmm >= quietStart && hhmm < quietEnd : hhmm >= quietStart || hhmm < quietEnd;
}

export function startProactivity(repo: Repo, timezone: string, notify: (title: string, body: string) => void) {
  let running = false;
  let stopped = false;
  const check = async () => {
    const settings = proactivitySettings(repo.userId);
    const now = new Date();
    if (running || stopped || document.hidden || settings.level === 'off' || isQuiet(now, timezone, settings)) return;
    running = true;
    const day = localDateOf(now, timezone);
    const seenKey = 'proactivity-seen:' + repo.userId;
    const today = localDateKey(day);
    const previous = readPref(seenKey, { date: '', keys: [] as string[] });
    const seen = new Set(previous.date === today ? previous.keys : []);
    const show = (key: string, title: string, body: string) => {
      if (seen.has(key) || stopped || document.hidden || proactivitySettings(repo.userId).level !== settings.level) return;
      seen.add(key);
      writePref(seenKey, { date: today, keys: [...seen] });
      notify(title, body);
    };
    try {
      const events = (await loadEventsInRange(repo, day, day, timezone)).filter((item) => !item.event.all_day && item.end > now);
      const next = events.find((item) => item.start > now);
      const conflict = events.find((item, index) => events[index + 1] && events[index + 1].start < item.end);
      if (conflict) show('conflict', 'Conflito na agenda', 'Há compromissos com horários sobrepostos hoje.');
      if (settings.level !== 'important' && next && next.start.getTime() - now.getTime() <= 30 * 60_000) {
        show('next:' + next.key, 'Compromisso próximo', next.event.title);
      }
      if (settings.level === 'advanced' && !seen.has('overdue')) {
        const tasks = await overdueTasks(repo, now, timezone);
        if (tasks.length) show('overdue', 'Tarefas atrasadas', `Você tem ${tasks.length} tarefa(s) em atraso.`);
      }
    } catch {
      // Um erro de conectividade não deve gerar um alerta de agenda.
    } finally {
      running = false;
    }
  };
  const timer = window.setInterval(check, 5 * 60_000);
  document.addEventListener('visibilitychange', check);
  window.addEventListener('jarvis:proactivity', check);
  void check();
  return () => {
    stopped = true;
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', check);
    window.removeEventListener('jarvis:proactivity', check);
  };
}
