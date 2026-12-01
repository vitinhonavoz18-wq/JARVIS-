import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { Zap, Radar as RadarIcon, ArrowRight, AlertTriangle, Info, ShieldAlert } from 'lucide-react';
import { useApp, useDerived } from '@/lib/app.tsx';
import { daySnapshot } from '@/core/agent/insights.ts';
import { attentionRadar, whatToDoNow } from '@/core/life/priorities.ts';
import { analyzeBudget } from '@/core/life/finance.ts';
import { hasSecret } from '@/core/brain/secrets.ts';
import { localDateKey, localDateOf } from '@/core/time.ts';
import { Card, CardHeader, Spinner } from '@/components/ui/index.tsx';
import { cn } from '@/lib/cn.ts';

/** Gráfico radar em SVG puro (leve no celular): atual x desejado, escala 0–10. */
export function RadarChart({ axes, size = 340 }: { axes: { label: string; current: number | null; desired: number | null }[]; size?: number }) {
  const n = axes.length;
  const c = size / 2;
  const r = c - 78;
  const pt = (i: number, v: number) => {
    const a = (Math.PI * 2 * i) / n - Math.PI / 2;
    return [c + Math.cos(a) * r * (v / 10), c + Math.sin(a) * r * (v / 10)] as const;
  };
  const poly = (key: 'current' | 'desired') => axes.map((a, i) => pt(i, a[key] ?? 0).join(',')).join(' ');
  if (n < 3) return <p className="text-sm text-muted">Mostre pelo menos 3 áreas para ver o gráfico.</p>;
  return (
    <svg viewBox={`0 0 ${size} ${size}`} overflow="visible" className="mx-auto w-full max-w-[360px]" role="img" aria-label="Roda da vida: situação atual e desejada">
      {[2, 4, 6, 8, 10].map((v) => <polygon key={v} points={axes.map((_, i) => pt(i, v).join(',')).join(' ')} fill="none" stroke="rgb(255 255 255 / 0.07)" />)}
      {axes.map((_, i) => <line key={i} x1={c} y1={c} x2={pt(i, 10)[0]} y2={pt(i, 10)[1]} stroke="rgb(255 255 255 / 0.06)" />)}
      <polygon points={poly('desired')} fill="rgb(139 92 246 / 0.10)" stroke="rgb(167 139 250)" strokeDasharray="4 3" strokeWidth="1.5" />
      <polygon points={poly('current')} fill="rgb(0 217 255 / 0.18)" stroke="rgb(0 217 255)" strokeWidth="2" style={{ filter: 'drop-shadow(0 0 6px rgb(0 217 255 / .6))' }} />
      {axes.map((a, i) => a.current != null && <circle key={i} cx={pt(i, a.current)[0]} cy={pt(i, a.current)[1]} r="3" fill="rgb(0 217 255)" />)}
      {axes.map((a, i) => {
        const [x, y] = pt(i, 11.4);
        return <text key={a.label} x={x} y={y} textAnchor={Math.abs(x - c) < 8 ? 'middle' : x > c ? 'start' : 'end'} dominantBaseline="middle" className="fill-[var(--color-muted)] text-[9.5px]">{a.label.split(' ')[0].length > 13 ? a.label.slice(0, 12) + '…' : a.label.split(' ')[0]}</text>;
      })}
    </svg>
  );
}

export function ScoreRing({ value, label, size = 120 }: { value: number | null; label: string; size?: number }) {
  const r = size / 2 - 8;
  const len = 2 * Math.PI * r;
  return (
    <div className="relative grid place-items-center" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90" aria-hidden>
        <circle cx={size / 2} cy={size / 2} r={r} stroke="rgb(255 255 255 / .08)" strokeWidth="8" fill="none" />
        {value != null && <circle cx={size / 2} cy={size / 2} r={r} stroke="url(#ring)" strokeWidth="8" fill="none" strokeLinecap="round" strokeDasharray={len} strokeDashoffset={len * (1 - value / 100)} style={{ transition: 'stroke-dashoffset .8s ease', filter: 'drop-shadow(0 0 6px rgb(0 217 255 / .5))' }} />}
        <defs><linearGradient id="ring" x1="0" x2="1"><stop offset="0" stopColor="#3B82F6" /><stop offset="1" stopColor="#00D9FF" /></linearGradient></defs>
      </svg>
      <div className="absolute text-center">
        <p className="font-display text-3xl font-semibold">{value ?? '—'}</p>
        <p className="label-tech !text-[0.55rem]">{label}</p>
      </div>
    </div>
  );
}

export function ProgressBar({ value, tone = 'cyan' }: { value: number | null; tone?: 'cyan' | 'violet' | 'warn' }) {
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.06]" role="progressbar" aria-valuenow={value == null ? undefined : Math.round(value * 100)} aria-valuemin={0} aria-valuemax={100}>
      <div className={cn('h-full rounded-full transition-all duration-700', tone === 'cyan' && 'bg-gradient-to-r from-tech to-cyan', tone === 'violet' && 'bg-violet', tone === 'warn' && 'bg-warn')} style={{ width: `${Math.round((value ?? 0) * 100)}%` }} />
    </div>
  );
}

/** Dados combinados para "O Que Fazer Agora" e "Radar de Atenção". */
function useLifeSignals() {
  const app = useApp();
  const tz = app.prefs.timezone;
  return useDerived(['life-signals', app.version, Math.floor(Date.now() / 120000)], async (repo) => {
    const now = new Date();
    const today = localDateKey(localDateOf(now, tz));
    const [snap, tasks, goals, decisions, notes, projects, budget] = await Promise.all([
      daySnapshot(repo, today, tz, now),
      repo.table('tasks').list({ isNull: ['deleted_at'], in: { status: ['todo', 'in_progress'] }, limit: 1000 }),
      repo.table('goals').list({ eq: { status: 'active' } }),
      repo.table('decisions').list({}).catch(() => []),
      repo.table('notes').list({ isNull: ['deleted_at'], limit: 3000 }),
      repo.table('projects').list({ isNull: ['deleted_at'] }),
      repo.table('budget_lines').list({ eq: { active: true } }).catch(() => []),
    ]);
    const safeNotes = notes.map((n) => ({ id: n.id, title: n.title, deleted_at: n.deleted_at, has_secret: n.has_secret || hasSecret(n.content_text) }));
    const input = { now, today, tasks, events: snap.events, goals, decisions, notes: safeNotes, projects };
    const b = budget.length ? analyzeBudget(budget) : null;
    return { now: whatToDoNow(input), radar: attentionRadar({ ...input, budgetBalance: b && b.income > 0 ? b.balance : null }) };
  });
}

export function NowCard({ className }: { className?: string }) {
  const s = useLifeSignals();
  return (
    <Card className={className}>
      <CardHeader title="O que fazer agora" icon={<Zap className="h-4 w-4" />} subtitle="As 3 ações mais relevantes neste momento" />
      <div className="px-5 pb-4">
        {s.isLoading ? <Spinner /> : s.data?.now.length ? (
          <ol className="space-y-2">
            {s.data.now.map((a, i) => (
              <li key={a.id}>
                <Link to={a.link} className="group flex gap-3 rounded-xl border border-line px-3 py-2.5 transition hover:border-cyan/40 hover:bg-cyan/5">
                  <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-cyan/15 font-mono text-xs text-cyan">{i + 1}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{a.title}</span>
                    <span className="block text-xs text-muted">{a.reason}</span>
                  </span>
                  <ArrowRight className="mt-1 h-4 w-4 shrink-0 text-muted transition group-hover:translate-x-0.5 group-hover:text-cyan" />
                </Link>
              </li>
            ))}
          </ol>
        ) : <p className="text-sm text-muted">Nada urgente agora. Bom momento para avançar uma meta ou estudar.</p>}
      </div>
    </Card>
  );
}

export function RadarCard({ className }: { className?: string }) {
  const s = useLifeSignals();
  const items = useMemo(() => s.data?.radar ?? [], [s.data]);
  const ICON = { critical: ShieldAlert, warning: AlertTriangle, info: Info };
  return (
    <Card className={className}>
      <CardHeader title="Radar de atenção" icon={<RadarIcon className="h-4 w-4" />} subtitle={items.length ? `${items.length} ponto(s) para avaliar` : 'Tudo sob controle'} />
      <div className="px-5 pb-4">
        {s.isLoading ? <Spinner /> : items.length ? (
          <ul className="space-y-2">
            {items.slice(0, 6).map((a) => {
              const Icon = ICON[a.severity];
              return (
                <li key={a.id} className="flex items-start gap-3 rounded-xl border border-line px-3 py-2.5">
                  <Icon className={cn('mt-0.5 h-4 w-4 shrink-0', a.severity === 'critical' ? 'text-danger' : a.severity === 'warning' ? 'text-warn' : 'text-cyan')} aria-label={a.severity} />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm">{a.title}</p>
                    <p className="text-[11px] text-muted">Origem: {a.source}</p>
                  </div>
                  <Link to={a.action.link} className="shrink-0 text-xs font-medium text-cyan hover:underline">{a.action.label}</Link>
                </li>
              );
            })}
          </ul>
        ) : <p className="text-sm text-muted">Nenhuma conta, meta, conflito ou pendência fora do lugar nos dados cadastrados.</p>}
      </div>
    </Card>
  );
}
