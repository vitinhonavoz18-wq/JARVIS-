import { useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { HeartPulse, Gauge, Target, Wallet, Plus, Trash2, Sparkles, ChevronDown, Eye, EyeOff, Split, TrendingUp } from 'lucide-react';
import type { BudgetKind, BudgetLine, Goal, LifeArea } from '@/core/types.ts';
import { useApp, useDerived, useRows } from '@/lib/app.tsx';
import { useJarvis } from '@/lib/jarvis.tsx';
import { DEFAULT_LIFE_AREAS, computeLifeScore, gapPlan, goalProgress } from '@/core/life/lifeScore.ts';
import { analyzeBudget, brl, financialHealth, monthly } from '@/core/life/finance.ts';
import { routineProgress } from '@/core/agent/insights.ts';
import { localDateKey, localDateOf, parseLocalDateKey } from '@/core/time.ts';
import { Badge, Button, Card, CardHeader, EmptyState, Field, Input, PageHeader, Select, Spinner } from '@/components/ui/index.tsx';
import { NowCard, ProgressBar, RadarChart, ScoreRing } from '@/components/life.tsx';
import { cn } from '@/lib/cn.ts';

export default function MyLife() {
  const app = useApp();
  const location = useLocation();
  useEffect(() => {
    if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView({ behavior: 'smooth' });
  }, [location.hash]);
  return (
    <div className="space-y-5">
      <PageHeader title="Minha Vida" subtitle={`Onde você está, onde quer chegar e o próximo passo, ${app.prefs.display_name}.`} />
      <div className="grid gap-5 lg:grid-cols-[1.1fr_1fr]">
        <LifeScoreCard />
        <NowCard />
      </div>
      <WheelCard />
      <GoalsCard />
      <BudgetCard />
    </div>
  );
}

/* ----------------------------------------------------------------- Life Score */
function LifeScoreCard() {
  const app = useApp();
  const tz = app.prefs.timezone;
  const [open, setOpen] = useState(false);
  const data = useDerived(['life-score', app.version], async (repo) => {
    const now = new Date();
    const today = localDateOf(now, tz);
    const [areas, goals, budget, routines, tasks] = await Promise.all([
      repo.table('life_areas').list({}),
      repo.table('goals').list({ in: { status: ['active', 'achieved'] } }),
      repo.table('budget_lines').list({ eq: { active: true } }),
      routineProgress(repo, today),
      repo.table('tasks').list({ isNull: ['deleted_at'], gte: { due_at: new Date(now.getTime() - 7 * 86400000).toISOString() }, lt: { due_at: now.toISOString() } }),
    ]);
    const evaluated = tasks.filter((t) => t.status !== 'cancelled');
    const b = budget.length ? financialHealth(analyzeBudget(budget)).score : null;
    const planned = routines.reduce((s, r) => s + r.planned, 0);
    return computeLifeScore({
      areas, goals: goals.filter((g) => (g.horizon ?? 'main') === 'main'),
      tasks: { completionRate: evaluated.length ? evaluated.filter((t) => t.status === 'done').length / evaluated.length : 0, sample: evaluated.length },
      habits: { consistency: planned ? routines.reduce((s, r) => s + Math.min(r.done, r.planned), 0) / planned : 0, active: routines.length },
      finance: b,
    });
  });
  const s = data.data;
  return (
    <Card className="p-5">
      <div className="flex flex-col items-center gap-5 sm:flex-row sm:items-start">
        {data.isLoading ? <Spinner /> : <ScoreRing value={s?.score ?? null} label="Life Score" />}
        <div className="min-w-0 flex-1">
          <h2 className="font-display text-lg font-semibold flex items-center gap-2"><Gauge className="h-5 w-5 text-cyan" /> JARVIS Life Score</h2>
          <p className="text-sm text-muted">{s?.score == null ? 'Ainda faltam dados para calcular. Avalie a Roda da Vida, cadastre metas ou o orçamento.' : 'Progresso rumo aos objetivos que você definiu — não é uma nota sobre você.'}</p>
          <ul className="mt-3 space-y-2">
            {s?.signals.map((x) => (
              <li key={x.key} className="text-xs">
                <div className="mb-1 flex justify-between gap-2"><span>{x.label}</span><span className="text-muted">{x.value == null ? 'sem dados' : `${Math.round(x.value * 100)}%`}</span></div>
                <ProgressBar value={x.value} tone={x.value == null ? 'violet' : 'cyan'} />
                <p className="mt-0.5 text-[11px] text-muted">{x.detail}</p>
              </li>
            ))}
          </ul>
          <button onClick={() => setOpen((v) => !v)} className="mt-3 inline-flex items-center gap-1 text-xs text-cyan cursor-pointer" aria-expanded={open}>
            Como é calculado <ChevronDown className={cn('h-3.5 w-3.5 transition', open && 'rotate-180')} />
          </button>
          {open && <ul className="mt-2 list-disc space-y-1 pl-4 text-xs text-muted">{s?.methodology.map((m) => <li key={m}>{m}</li>)}</ul>}
        </div>
      </div>
    </Card>
  );
}

/* --------------------------------------------------------------- Roda da vida */
function WheelCard() {
  const app = useApp();
  const areas = useRows('life_areas', { order: [{ field: 'position', asc: true }] });
  const [busy, setBusy] = useState(false);
  const [newArea, setNewArea] = useState('');
  const rows = areas.data ?? [];
  const visible = rows.filter((a) => a.visible);
  const t = app.repo.table('life_areas');

  const start = async () => {
    setBusy(true);
    try {
      const existing = new Set(rows.map((r) => r.key));
      let pos = rows.length;
      for (const a of DEFAULT_LIFE_AREAS) if (!existing.has(a.key)) await t.insert({ key: a.key, name: a.name, position: pos++, weight: 1, visible: true });
    } finally {
      setBusy(false);
    }
  };
  const set = (a: LifeArea, patch: Partial<LifeArea>) => t.update(a.id, { ...patch, assessed_at: new Date().toISOString() });
  const add = async () => {
    const name = newArea.trim();
    if (!name) return;
    const key = name.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || `area_${rows.length}`;
    if (rows.some((r) => r.key === key)) return;
    await t.insert({ key, name, position: rows.length, weight: 1, visible: true });
    setNewArea('');
  };
  const gaps = visible.filter((a) => a.current_score != null && a.desired_score != null).sort((a, b) => (b.desired_score! - b.current_score!) - (a.desired_score! - a.current_score!));

  return (
    <Card id="roda">
      <CardHeader title="Roda da vida" icon={<HeartPulse className="h-4 w-4" />} subtitle="Sua autoavaliação: atual (ciano) × desejado (violeta), de 0 a 10" />
      <div className="px-5 pb-5">
        {areas.isLoading ? <Spinner /> : !rows.length ? (
          <EmptyState icon={<HeartPulse className="h-5 w-5" />} title="Avalie as áreas da sua vida" text="São 10 áreas (financeiro, carreira, negócios, saúde…). Você dá as notas; o JARVIS não atribui notas a aspectos subjetivos." action={<Button onClick={start} loading={busy}><Sparkles className="h-4 w-4" /> Começar avaliação</Button>} />
        ) : (
          <div className="grid gap-6 lg:grid-cols-[minmax(0,340px)_1fr]">
            <div>
              <RadarChart axes={visible.map((a) => ({ label: a.name, current: a.current_score, desired: a.desired_score }))} />
              {gaps.length > 0 && gaps[0].desired_score! - gaps[0].current_score! > 0 && (
                <p className="mt-2 rounded-xl border border-violet/30 bg-violet/5 p-3 text-xs">
                  <strong className="text-violet">Maior distância:</strong> {gaps[0].name} ({gaps[0].current_score} → {gaps[0].desired_score}). Um bom foco para o próximo mês.
                </p>
              )}
            </div>
            <ul className="space-y-2">
              {rows.map((a) => (
                <li key={a.id} className={cn('rounded-xl border border-line px-3 py-2', !a.visible && 'opacity-50')}>
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">{a.name}</span>
                    <label className="text-[11px] text-muted">peso
                      <select value={a.weight} onChange={(e) => t.update(a.id, { weight: Number(e.target.value) })} className="ml-1 rounded bg-void px-1 text-ink" aria-label={`Peso de ${a.name}`}>{[0, 1, 2, 3, 4, 5].map((w) => <option key={w}>{w}</option>)}</select>
                    </label>
                    <button onClick={() => t.update(a.id, { visible: !a.visible })} className="text-muted hover:text-ink cursor-pointer" aria-label={a.visible ? `Ocultar ${a.name}` : `Mostrar ${a.name}`}>{a.visible ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}</button>
                  </div>
                  {a.visible && (
                    <div className="mt-1.5 grid grid-cols-2 gap-3">
                      <ScoreSlider label="Atual" value={a.current_score} onChange={(v) => set(a, { current_score: v })} name={a.name} tone="cyan" />
                      <ScoreSlider label="Desejado" value={a.desired_score} onChange={(v) => set(a, { desired_score: v })} name={a.name} tone="violet" />
                    </div>
                  )}
                </li>
              ))}
              <li className="flex gap-2 pt-1">
                <Input value={newArea} onChange={(e) => setNewArea(e.target.value)} placeholder="Nova área (ex.: Espiritualidade)" aria-label="Nova área da vida" onKeyDown={(e) => e.key === 'Enter' && add()} />
                <Button variant="soft" onClick={add} disabled={!newArea.trim()}><Plus className="h-4 w-4" /></Button>
              </li>
            </ul>
          </div>
        )}
      </div>
    </Card>
  );
}

function ScoreSlider({ label, value, onChange, name, tone }: { label: string; value: number | null; onChange: (v: number) => void; name: string; tone: 'cyan' | 'violet' }) {
  const [v, setV] = useState(value ?? 5);
  useEffect(() => setV(value ?? 5), [value]);
  return (
    <label className={cn('block text-[11px] text-muted', value == null && 'opacity-50')}>
      <span className="flex justify-between">{label}<span className={tone === 'cyan' ? 'text-cyan' : 'text-violet'}>{value == null ? '—' : value}</span></span>
      <input type="range" min={0} max={10} step={1} value={v} onChange={(e) => setV(Number(e.target.value))} onPointerUp={() => onChange(v)} onKeyUp={() => onChange(v)} onBlur={() => v !== value && onChange(v)}
        className={cn('w-full', tone === 'cyan' ? 'accent-cyan' : 'accent-violet')} aria-label={`${label} — ${name}`} />
    </label>
  );
}

/* ---------------------------------------------- Vida atual × vida desejada */
function GoalsCard() {
  const app = useApp();
  const { toast } = useJarvis();
  const tz = app.prefs.timezone;
  const today = localDateKey(localDateOf(new Date(), tz));
  const goals = useRows('goals', { order: [{ field: 'created_at', asc: true }] });
  const areas = useRows('life_areas', { order: [{ field: 'position', asc: true }] });
  const [form, setForm] = useState({ title: '', area_key: '', baseline: '', target: '', unit: '', due_date: '' });
  const all = goals.data ?? [];
  const main = all.filter((g) => (g.horizon ?? 'main') === 'main' && g.status !== 'dropped');
  const children = (id: string) => all.filter((g) => g.parent_id === id).sort((a, b) => (a.due_date ?? '').localeCompare(b.due_date ?? ''));
  const areaName = (k: string | null | undefined) => (areas.data ?? []).find((a) => a.key === k)?.name ?? DEFAULT_LIFE_AREAS.find((a) => a.key === k)?.name ?? null;

  const create = async () => {
    const target = form.target ? Number(form.target.replace(',', '.')) : null;
    const baseline = form.baseline ? Number(form.baseline.replace(',', '.')) : null;
    if (!form.title.trim() || (target != null && Number.isNaN(target)) || (baseline != null && Number.isNaN(baseline))) return;
    await app.repo.table('goals').insert({ title: form.title.trim(), area_key: form.area_key || null, target, baseline, current: baseline ?? 0, unit: form.unit.trim() || null, due_date: form.due_date || null, horizon: 'main', status: 'active' });
    setForm({ title: '', area_key: form.area_key, baseline: '', target: '', unit: '', due_date: '' });
  };

  /** Divide a meta em marcos mensais lineares (ponto de partida → alvo), registrados como metas filhas reais. */
  const split = async (g: Goal) => {
    if (g.target == null || !g.due_date) return toast({ title: 'Defina alvo e prazo', body: 'Para dividir em marcos mensais, a meta precisa de valor-alvo e data.', tone: 'error' });
    if (children(g.id).length && !window.confirm('Esta meta já tem marcos. Criar novamente substituirá os marcos ainda não concluídos. Continuar?')) return;
    for (const c of children(g.id)) if (c.status === 'active') await app.repo.table('goals').remove(c.id);
    const start = parseLocalDateKey(today);
    const end = parseLocalDateKey(g.due_date);
    const months = Math.max(1, (end.year - start.year) * 12 + (end.month - start.month));
    const from = Number(g.current);
    const step = (Number(g.target) - from) / months;
    for (let i = 1; i <= months; i++) {
      const d = i === months ? g.due_date : localDateKey({ year: start.year + Math.floor((start.month - 1 + i) / 12), month: ((start.month - 1 + i) % 12) + 1, day: Math.min(start.day, 28) });
      await app.repo.table('goals').insert({ title: `${g.title} — marco ${i}/${months}`, parent_id: g.id, horizon: 'milestone', area_key: g.area_key ?? null, baseline: from, target: Math.round((from + step * i) * 100) / 100, current: from, unit: g.unit, due_date: d, status: 'active' });
    }
    toast({ title: 'Plano criado', body: `${months} marco(s) mensal(is) de ${fmt(step, g.unit)} cada. Ajuste se a realidade mudar — não é garantia de resultado.`, tone: 'success' });
  };

  return (
    <Card id="metas">
      <CardHeader title="Vida atual × vida desejada" icon={<Target className="h-4 w-4" />} subtitle="Metas com ponto de partida, alvo e prazo viram um plano com ritmo necessário" />
      <div className="space-y-3 px-5 pb-5">
        {goals.isLoading ? <Spinner /> : main.length ? main.map((g) => {
          const p = gapPlan(g, today);
          const prog = goalProgress(g);
          const kids = children(g.id);
          return (
            <div key={g.id} className="rounded-2xl border border-line p-4">
              <div className="flex flex-wrap items-start gap-2">
                <div className="min-w-0 flex-1">
                  <p className="font-medium">{g.title}</p>
                  <div className="mt-0.5 flex flex-wrap gap-1.5">
                    {areaName(g.area_key) && <Badge tone="violet">{areaName(g.area_key)}</Badge>}
                    {g.status === 'achieved' && <Badge tone="success">Alcançada</Badge>}
                    {p?.overdue && <Badge tone="danger">Prazo vencido</Badge>}
                  </div>
                </div>
                <Button variant="ghost" size="sm" onClick={() => split(g)} title="Dividir em marcos mensais"><Split className="h-4 w-4" /> Plano</Button>
                <button onClick={() => window.confirm(`Excluir a meta “${g.title}” e seus marcos?`) && app.repo.table('goals').remove(g.id)} className="p-2 text-muted hover:text-danger cursor-pointer" aria-label={`Excluir meta ${g.title}`}><Trash2 className="h-4 w-4" /></button>
              </div>
              {g.target != null && (
                <>
                  <div className="mt-3 grid grid-cols-3 gap-2 text-center text-xs">
                    <div className="rounded-lg bg-white/[0.03] p-2"><p className="text-muted">Partida</p><p className="font-mono">{fmt(g.baseline ?? 0, g.unit)}</p></div>
                    <div className="rounded-lg bg-cyan/10 p-2"><p className="text-muted">Atual</p>
                      <input defaultValue={g.current} inputMode="decimal" onBlur={(e) => { const v = Number(e.target.value.replace(',', '.')); if (!Number.isNaN(v) && v !== Number(g.current)) app.repo.table('goals').update(g.id, { current: v, status: v >= Number(g.target) ? 'achieved' : 'active' }); }} className="w-full bg-transparent text-center font-mono text-cyan focus:outline-none" aria-label={`Valor atual de ${g.title}`} />
                    </div>
                    <div className="rounded-lg bg-violet/10 p-2"><p className="text-muted">Desejado</p><p className="font-mono">{fmt(g.target, g.unit)}</p></div>
                  </div>
                  <div className="mt-3"><ProgressBar value={prog} /></div>
                  {p && (
                    <p className="mt-2 text-xs text-muted">
                      Faltam <strong className="text-ink">{fmt(p.gap, g.unit)}</strong>
                      {p.monthsLeft != null && <> em {p.monthsLeft} mês(es)</>}
                      {p.perMonth != null && p.gap > 0 && <> — ritmo necessário de <strong className="text-ink">{fmt(p.perMonth, g.unit)}/mês</strong> ({fmt(p.perWeek!, g.unit)}/semana)</>}.
                      {' '}Estimativa linear, não garantia.
                    </p>
                  )}
                </>
              )}
              {kids.length > 0 && (
                <details className="mt-3">
                  <summary className="cursor-pointer text-xs text-cyan">{kids.length} marco(s) · {kids.filter((k) => k.status === 'achieved').length} alcançado(s)</summary>
                  <ul className="mt-2 space-y-1">
                    {kids.map((k) => (
                      <li key={k.id} className="flex items-center gap-2 text-xs">
                        <input type="checkbox" checked={k.status === 'achieved'} onChange={(e) => app.repo.table('goals').update(k.id, { status: e.target.checked ? 'achieved' : 'active' })} aria-label={`Marco alcançado: ${k.title}`} className="accent-cyan" />
                        <span className={cn('flex-1', k.status === 'achieved' && 'text-muted line-through')}>{fmt(k.target ?? 0, k.unit)} até {k.due_date?.split('-').reverse().join('/')}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          );
        }) : <p className="text-sm text-muted">Nenhuma meta ainda. Exemplo: “Renda mensal”, partida 5.000, desejado 20.000, em 12 meses.</p>}

        <details className="rounded-2xl border border-dashed border-line p-4" open={!main.length}>
          <summary className="cursor-pointer text-sm font-medium text-cyan">+ Nova meta de vida</summary>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Field label="Meta"><Input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="Ex.: Renda mensal" /></Field>
            <Field label="Área da vida"><Select value={form.area_key} onChange={(e) => setForm({ ...form, area_key: e.target.value })}><option value="">—</option>{(areas.data?.length ? areas.data : DEFAULT_LIFE_AREAS).map((a) => <option key={a.key} value={a.key}>{a.name}</option>)}</Select></Field>
            <Field label="Unidade"><Input value={form.unit} onChange={(e) => setForm({ ...form, unit: e.target.value })} placeholder="R$, clientes, horas…" /></Field>
            <Field label="Situação atual"><Input inputMode="decimal" value={form.baseline} onChange={(e) => setForm({ ...form, baseline: e.target.value })} placeholder="5000" /></Field>
            <Field label="Situação desejada"><Input inputMode="decimal" value={form.target} onChange={(e) => setForm({ ...form, target: e.target.value })} placeholder="20000" /></Field>
            <Field label="Prazo"><Input type="date" value={form.due_date} onChange={(e) => setForm({ ...form, due_date: e.target.value })} /></Field>
          </div>
          <Button className="mt-3" onClick={create} disabled={!form.title.trim()}><TrendingUp className="h-4 w-4" /> Criar meta</Button>
        </details>
      </div>
    </Card>
  );
}

function fmt(n: number, unit: string | null | undefined) {
  const v = Number(n).toLocaleString('pt-BR', { maximumFractionDigits: 2 });
  if (!unit) return v;
  return /^r\$$/i.test(unit) ? `R$ ${v}` : `${v} ${unit}`;
}

/* ------------------------------------------------------------- Orçamento */
const KIND: { value: BudgetKind; label: string }[] = [
  { value: 'income', label: 'Receita' },
  { value: 'expense', label: 'Despesa' },
  { value: 'investment', label: 'Investimento / reserva' },
  { value: 'debt', label: 'Dívida / parcela' },
  { value: 'transfer', label: 'Transferência entre contas' },
];

function BudgetCard() {
  const app = useApp();
  const lines = useRows('budget_lines', { order: [{ field: 'created_at', asc: true }] });
  const [form, setForm] = useState<{ kind: BudgetKind; name: string; amount: string; frequency: BudgetLine['frequency']; essential: boolean }>({ kind: 'expense', name: '', amount: '', frequency: 'monthly', essential: false });
  const rows = useMemo(() => lines.data ?? [], [lines.data]);
  const a = useMemo(() => analyzeBudget(rows), [rows]);
  const health = useMemo(() => financialHealth(a), [a]);

  const add = async () => {
    const amount = Number(form.amount.replace(/\./g, '').replace(',', '.'));
    if (!form.name.trim() || !(amount >= 0)) return;
    await app.repo.table('budget_lines').insert({ kind: form.kind, name: form.name.trim(), amount, frequency: form.frequency, essential: form.kind === 'expense' && form.essential, active: true });
    setForm({ ...form, name: '', amount: '' });
  };
  const tone = a.status === 'deficit' ? 'danger' : a.status === 'apertado' ? 'warn' : a.status === 'sem_dados' ? 'default' : 'success';
  const label = { sem_dados: 'Sem dados suficientes', deficit: 'Déficit', apertado: 'Apertado', equilibrado: 'Equilibrado', folga: 'Com folga' }[a.status];

  return (
    <Card id="financas">
      <CardHeader title="Orçamento mensal" icon={<Wallet className="h-4 w-4" />} subtitle="Receitas, despesas, investimentos e dívidas — investimento não é gasto, transferência não é despesa" />
      <div className="grid gap-5 px-5 pb-5 lg:grid-cols-[1fr_1fr]">
        <div>
          <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-3">
            <Stat label="Renda" value={brl(a.income)} />
            <Stat label="Despesas" value={brl(a.expenses)} />
            <Stat label="Investimentos" value={brl(a.investments)} />
            <Stat label="Dívidas" value={brl(a.debts)} />
            <Stat label="Comprometido" value={brl(a.committed)} hint={a.commitmentPct != null ? `${a.commitmentPct}% da renda` : undefined} />
            <Stat label="Saldo projetado" value={brl(a.balance)} tone={a.balance < 0 ? 'danger' : 'success'} />
          </div>
          <div className="mt-3 flex items-center gap-2"><Badge tone={tone}>{label}</Badge>{health.score != null && <span className="text-xs text-muted">Saúde financeira: <strong className="text-ink">{health.score}/100</strong></span>}</div>
          <ul className="mt-2 space-y-1 text-sm">{a.findings.map((f) => <li key={f}>• {f}</li>)}</ul>
          {health.score != null && (
            <details className="mt-2 text-xs text-muted">
              <summary className="cursor-pointer text-cyan">Critérios do indicador</summary>
              <ul className="mt-1 space-y-0.5">{health.criteria.map((c) => <li key={c.label}>{c.label}: {c.points}/{c.max}</li>)}</ul>
              <p className="mt-1">Critérios de educação financeira amplamente usados (gastar menos do que ganha, poupar parte da renda, controlar dívidas). Não substitui um planejador financeiro.</p>
            </details>
          )}
        </div>
        <div>
          {lines.isLoading ? <Spinner /> : (
            <ul className="max-h-72 space-y-1 overflow-y-auto scroll-thin">
              {rows.map((l) => (
                <li key={l.id} className={cn('flex items-center gap-2 rounded-lg border border-line px-3 py-1.5 text-sm', !l.active && 'opacity-50')}>
                  <span className={cn('h-2 w-2 shrink-0 rounded-full', l.kind === 'income' ? 'bg-success' : l.kind === 'investment' ? 'bg-cyan' : l.kind === 'debt' ? 'bg-danger' : l.kind === 'transfer' ? 'bg-muted' : 'bg-warn')} aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{l.name}{l.essential && <span className="ml-1 text-[10px] text-muted">essencial</span>}</span>
                  <span className="font-mono text-xs">{brl(monthly(l))}/mês</span>
                  <button onClick={() => app.repo.table('budget_lines').update(l.id, { active: !l.active })} className="text-muted hover:text-ink cursor-pointer" aria-label={l.active ? `Pausar ${l.name}` : `Reativar ${l.name}`}>{l.active ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}</button>
                  <button onClick={() => app.repo.table('budget_lines').remove(l.id)} className="text-muted hover:text-danger cursor-pointer" aria-label={`Excluir ${l.name}`}><Trash2 className="h-3.5 w-3.5" /></button>
                </li>
              ))}
              {!rows.length && <li className="text-sm text-muted">Comece pela renda mensal e pelos gastos fixos (aluguel, transporte, alimentação…).</li>}
            </ul>
          )}
          <div className="mt-3 grid grid-cols-2 gap-2">
            <Select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as BudgetKind })} aria-label="Tipo de lançamento">{KIND.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}</Select>
            <Select value={form.frequency} onChange={(e) => setForm({ ...form, frequency: e.target.value as BudgetLine['frequency'] })} aria-label="Frequência"><option value="monthly">Mensal</option><option value="weekly">Semanal</option><option value="yearly">Anual</option></Select>
            <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Descrição (ex.: Aluguel)" aria-label="Descrição" />
            <Input value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} inputMode="decimal" placeholder="Valor (R$)" aria-label="Valor" onKeyDown={(e) => e.key === 'Enter' && add()} />
          </div>
          <div className="mt-2 flex items-center justify-between">
            {form.kind === 'expense' ? <label className="flex items-center gap-2 text-xs text-muted"><input type="checkbox" checked={form.essential} onChange={(e) => setForm({ ...form, essential: e.target.checked })} className="accent-cyan" /> Essencial</label> : <span />}
            <Button variant="soft" onClick={add} disabled={!form.name.trim() || !form.amount}><Plus className="h-4 w-4" /> Adicionar</Button>
          </div>
        </div>
      </div>
    </Card>
  );
}

function Stat({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: 'danger' | 'success' }) {
  return (
    <div className="rounded-xl bg-white/[0.03] p-2.5">
      <p className="text-[11px] text-muted">{label}</p>
      <p className={cn('font-mono text-sm', tone === 'danger' && 'text-danger', tone === 'success' && 'text-success')}>{value}</p>
      {hint && <p className="text-[10px] text-muted">{hint}</p>}
    </div>
  );
}
