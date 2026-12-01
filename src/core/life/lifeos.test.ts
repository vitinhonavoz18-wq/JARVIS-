import { describe, it, expect } from 'vitest';
import { analyzeBudget, financialHealth, monthly, simulateSavings, type BudgetInput } from './finance.ts';
import { computeLifeScore, gapPlan, goalProgress } from './lifeScore.ts';
import { attentionRadar, whatToDoNow } from './priorities.ts';
import type { CalendarEvent, Decision, Goal, Task } from '../types.ts';

const line = (kind: BudgetInput['kind'], name: string, amount: number, extra: Partial<BudgetInput> = {}): BudgetInput => ({ kind, name, amount, frequency: 'monthly', essential: false, active: true, ...extra });

describe('Orçamento — exemplo do onboarding', () => {
  const lines = [
    line('income', 'Renda mensal', 2000),
    line('expense', 'Aluguel', 500, { essential: true }),
    line('expense', 'Moto', 300, { essential: true }),
    line('expense', 'Alimentação', 700, { essential: true }),
    line('investment', 'Investimentos', 500),
    line('expense', 'Lazer', 50),
  ];
  const a = analyzeBudget(lines);
  it('comprometimento de R$ 2.050 e déficit de R$ 50', () => {
    expect(a.income).toBe(2000);
    expect(a.expenses).toBe(1550);
    expect(a.investments).toBe(500);
    expect(a.committed).toBe(2050);
    expect(a.balance).toBe(-50);
    expect(a.status).toBe('deficit');
    expect(a.commitmentPct).toBe(102.5);
  });
  it('explica que o investimento não é gasto e que, sem ele, as contas fecham', () => {
    expect(a.findings.join(' ')).toMatch(/Déficit projetado de R\$\s?50,00/);
    expect(a.findings.join(' ')).toMatch(/Sem os investimentos planejados/);
  });
  it('transferências entre contas próprias não contam como gasto', () => {
    const b = analyzeBudget([...lines, line('transfer', 'Para poupança', 300)]);
    expect(b.committed).toBe(2050);
    expect(b.transfers).toBe(300);
  });
  it('converte frequências para o mês', () => {
    expect(monthly({ amount: 1200, frequency: 'yearly' })).toBe(100);
    expect(monthly({ amount: 100, frequency: 'weekly' })).toBeCloseTo(433.33, 2);
  });
  it('saúde financeira tem critérios explícitos e não inventa sem renda', () => {
    const h = financialHealth(a);
    expect(h.score).not.toBeNull();
    expect(h.score!).toBeLessThan(60); // déficit não pode parecer saudável
    expect(h.criteria[0].points).toBe(0);
    expect(h.criteria.reduce((s, c) => s + c.max, 0)).toBe(100);
    expect(financialHealth(analyzeBudget([line('expense', 'x', 10)])).score).toBeNull();
  });
  it('simulação declara as hipóteses', () => {
    const s = simulateSavings(500, 12);
    expect(s.total).toBe(6000);
    expect(s.assumptions).toMatch(/sem rendimento/);
    expect(simulateSavings(100, 2, 1).total).toBe(201);
  });
});

describe('Life Score', () => {
  it('sem dados suficientes não mostra nota', () => {
    const r = computeLifeScore({ areas: [], goals: [] });
    expect(r.score).toBeNull();
    expect(r.methodology.join(' ')).toMatch(/não o seu valor/);
  });
  it('usa só a autoavaliação e as metas do próprio usuário, com pesos', () => {
    const r = computeLifeScore({
      areas: [
        { key: 'financeiro', name: 'Financeiro', current_score: 4, desired_score: 8, weight: 3, visible: true },
        { key: 'saude', name: 'Saúde', current_score: 8, desired_score: 8, weight: 1, visible: true },
        { key: 'lazer', name: 'Lazer', current_score: null, desired_score: 7, weight: 1, visible: true },
      ],
      goals: [{ target: 20000, current: 5000, baseline: 5000, status: 'active' }, { target: 100, current: 55, baseline: 10, status: 'active' }],
    });
    // roda = (0.5*3 + 1*1)/4 = 0.625 ; metas = (0 + 0.5)/2 = 0.25 → média 0.4375
    expect(r.score).toBe(44);
    expect(r.signals.find((s) => s.key === 'tarefas')!.value).toBeNull();
  });
  it('progresso de meta considera o ponto de partida', () => {
    expect(goalProgress({ target: 100, current: 55, baseline: 10 })).toBe(0.5);
    expect(goalProgress({ target: null, current: 1, baseline: 0 })).toBeNull();
  });
  it('vida atual x desejada: ritmo necessário', () => {
    const p = gapPlan({ title: 'Renda', target: 20000, current: 5000, baseline: 5000, due_date: '2027-12-01', unit: 'R$' }, '2026-12-01')!;
    expect(p.gap).toBe(15000);
    expect(p.monthsLeft).toBe(12);
    expect(p.perMonth).toBe(1250);
  });
});

const NOW = new Date('2026-12-01T13:00:00.000Z'); // 10h em Salvador
const task = (p: Partial<Task>): Task => ({
  id: p.id ?? Math.random().toString(36).slice(2), user_id: 'u', created_at: '', updated_at: '', title: 'T', description: null, category: null, priority: 'medium', status: 'todo',
  due_at: null, all_day: false, project_id: null, recurrence: null, series_id: null, notes: null, position: 0, completed_at: null, deleted_at: null, source: 'manual', ...p,
});
const event = (title: string, start: string, end: string) => ({ event: { id: title, title, all_day: false } as CalendarEvent, start: new Date(start), end: new Date(end) });

describe('O Que Fazer Agora', () => {
  it('no máximo 3 ações, cada uma com motivo; compromisso iminente vem primeiro', () => {
    const r = whatToDoNow({
      now: NOW, today: '2026-12-01',
      tasks: [
        task({ id: 'a', title: 'Enviar proposta', priority: 'urgent', due_at: '2026-11-30T15:00:00Z' }),
        task({ id: 'b', title: 'Ligar para fornecedor', priority: 'high', due_at: '2026-12-01T20:00:00Z' }),
        task({ id: 'c', title: 'Organizar arquivos', priority: 'low' }),
        task({ id: 'd', title: 'Planejar 2028', priority: 'high', due_at: '2027-06-01T12:00:00Z' }),
        task({ id: 'e', title: 'Concluída', status: 'done', due_at: '2026-11-29T12:00:00Z' }),
      ],
      events: [event('Reunião com a equipe', '2026-12-01T13:40:00Z', '2026-12-01T14:40:00Z')],
    });
    expect(r).toHaveLength(3);
    expect(r[0].kind).toBe('event');
    expect(r[1].title).toBe('Enviar proposta');
    expect(r[1].reason).toMatch(/atrasada/i);
    expect(r.map((x) => x.title)).not.toContain('Planejar 2028');
    expect(r.map((x) => x.title)).not.toContain('Concluída');
    expect(r.every((x) => x.reason.length > 5)).toBe(true);
  });
  it('sem nada pendente, não inventa ações', () => {
    expect(whatToDoNow({ now: NOW, today: '2026-12-01', tasks: [], events: [] })).toEqual([]);
  });
});

describe('Radar de Atenção', () => {
  it('aponta origem e ação: atraso, conflito, meta fora do ritmo, déficit, credencial e revisão', () => {
    const goal = { id: 'g', title: 'Faturar 100 mil', target: 100000, current: 5000, baseline: 0, status: 'active', due_date: '2027-01-01', created_at: '2026-06-01T00:00:00Z' } as Goal;
    const dec = { id: 'x', title: 'Comissão 25%', review_on: '2026-11-30', status: 'decided' } as Decision;
    const r = attentionRadar({
      now: NOW, today: '2026-12-01',
      tasks: [task({ title: 'Atrasada', due_at: '2026-11-28T12:00:00Z' })],
      events: [event('A', '2026-12-01T17:00:00Z', '2026-12-01T18:00:00Z'), event('B', '2026-12-01T17:30:00Z', '2026-12-01T18:30:00Z')],
      goals: [goal], decisions: [dec], notes: [{ id: 'n', title: 'tokens', has_secret: true, deleted_at: null }], budgetBalance: -50,
    });
    const ids = r.map((x) => x.id.split(':')[0]);
    expect(ids).toEqual(expect.arrayContaining(['tasks', 'conflict', 'goal', 'budget', 'sec', 'dec']));
    expect(r[0].severity).toBe('critical');
    expect(r.every((x) => x.source && x.action.link)).toBe(true);
  });
});
