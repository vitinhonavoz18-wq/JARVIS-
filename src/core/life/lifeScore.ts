import type { Goal, LifeArea } from '../types.ts';

/** Áreas padrão da Roda da Vida — o usuário pode renomear, ocultar ou criar outras. */
export const DEFAULT_LIFE_AREAS: { key: string; name: string }[] = [
  { key: 'financeiro', name: 'Financeiro' },
  { key: 'carreira', name: 'Carreira' },
  { key: 'negocios', name: 'Negócios' },
  { key: 'conhecimento', name: 'Conhecimento' },
  { key: 'saude', name: 'Saúde e bem-estar' },
  { key: 'produtividade', name: 'Produtividade' },
  { key: 'desenvolvimento', name: 'Desenvolvimento pessoal' },
  { key: 'relacionamentos', name: 'Relacionamentos' },
  { key: 'lazer', name: 'Lazer' },
  { key: 'proposito', name: 'Propósito e objetivos' },
];

export interface Signal {
  /** Identificador do critério. */
  key: string;
  label: string;
  /** 0..1 ou null quando não há dados suficientes. */
  value: number | null;
  detail: string;
}

export interface LifeScoreInput {
  areas: Pick<LifeArea, 'key' | 'name' | 'current_score' | 'desired_score' | 'weight' | 'visible'>[];
  goals: Pick<Goal, 'target' | 'current' | 'baseline' | 'status'>[];
  /** Taxa de conclusão de tarefas nos últimos 7 dias (0..1) e quantidade de tarefas avaliadas. */
  tasks?: { completionRate: number; sample: number };
  /** Consistência de hábitos na semana (0..1) e número de hábitos ativos. */
  habits?: { consistency: number; active: number };
  /** Saúde financeira 0..100 (ver finance.ts) ou null. */
  finance?: number | null;
}

export interface LifeScore {
  score: number | null;
  signals: Signal[];
  coverage: number;
  methodology: string[];
}

/** Progresso de uma meta de 0 a 1 considerando o ponto de partida. */
export function goalProgress(g: Pick<Goal, 'target' | 'current' | 'baseline'>): number | null {
  if (g.target == null) return null;
  const base = g.baseline ?? 0;
  const span = Number(g.target) - Number(base);
  if (span === 0) return Number(g.current) >= Number(g.target) ? 1 : 0;
  return clamp01((Number(g.current) - Number(base)) / span);
}

function clamp01(n: number) {
  return Math.max(0, Math.min(1, n));
}

/**
 * JARVIS Life Score: progresso em direção aos objetivos que o PRÓPRIO usuário definiu.
 * Não mede valor pessoal. Critério sem dados não entra na média; com menos de 2 critérios, não há nota.
 */
export function computeLifeScore(i: LifeScoreInput): LifeScore {
  const visible = i.areas.filter((a) => a.visible !== false && a.weight > 0);
  const assessed = visible.filter((a) => a.current_score != null && a.desired_score != null && a.desired_score > 0);
  const wheel = assessed.length
    ? assessed.reduce((s, a) => s + clamp01(a.current_score! / a.desired_score!) * a.weight, 0) / assessed.reduce((s, a) => s + a.weight, 0)
    : null;
  const active = i.goals.filter((g) => g.status === 'active' || g.status === 'achieved');
  const prog = active.map((g) => (g.status === 'achieved' ? 1 : goalProgress(g))).filter((v): v is number => v != null);
  const goals = prog.length ? prog.reduce((a, b) => a + b, 0) / prog.length : null;

  const signals: Signal[] = [
    { key: 'roda', label: 'Roda da vida (atual ÷ desejado)', value: wheel, detail: assessed.length ? `${assessed.length} de ${visible.length} áreas avaliadas por você` : 'Avalie suas áreas para incluir este critério' },
    { key: 'metas', label: 'Progresso das metas', value: goals, detail: prog.length ? `${prog.length} meta(s) com alvo numérico` : 'Cadastre metas com valor-alvo' },
    {
      key: 'tarefas', label: 'Execução de tarefas (7 dias)',
      value: i.tasks && i.tasks.sample >= 3 ? clamp01(i.tasks.completionRate) : null,
      detail: i.tasks && i.tasks.sample >= 3 ? `${Math.round(i.tasks.completionRate * 100)}% de ${i.tasks.sample} tarefas` : 'Menos de 3 tarefas com prazo na semana',
    },
    {
      key: 'habitos', label: 'Consistência de hábitos',
      value: i.habits && i.habits.active > 0 ? clamp01(i.habits.consistency) : null,
      detail: i.habits && i.habits.active > 0 ? `${i.habits.active} hábito(s) ativo(s)` : 'Nenhum hábito ativo',
    },
    { key: 'financas', label: 'Organização financeira', value: i.finance != null ? clamp01(i.finance / 100) : null, detail: i.finance != null ? `Saúde financeira ${i.finance}/100` : 'Preencha o orçamento mensal' },
  ];
  const withData = signals.filter((s) => s.value != null);
  const score = withData.length >= 2 ? Math.round((withData.reduce((a, s) => a + s.value!, 0) / withData.length) * 100) : null;
  return {
    score,
    signals,
    coverage: withData.length / signals.length,
    methodology: [
      'Cada critério vira um valor de 0 a 1 e a nota é a média dos critérios que têm dados, de 0 a 100.',
      'A Roda da Vida usa só as notas que você mesmo deu (atual ÷ desejado), ponderadas pelo peso de cada área.',
      'Critérios sem dados ficam de fora — com menos de dois critérios, o JARVIS não mostra nota.',
      'O indicador mede progresso rumo aos seus objetivos, não o seu valor como pessoa.',
    ],
  };
}

/** Diferença entre vida atual e desejada para uma meta numérica, com ritmo necessário. */
export function gapPlan(g: Pick<Goal, 'title' | 'target' | 'current' | 'baseline' | 'due_date' | 'unit'>, today: string) {
  if (g.target == null) return null;
  const gap = Number(g.target) - Number(g.current);
  let monthsLeft: number | null = null;
  if (g.due_date) {
    const [y1, m1, d1] = today.split('-').map(Number);
    const [y2, m2, d2] = g.due_date.split('-').map(Number);
    monthsLeft = Math.max(0, (y2 - y1) * 12 + (m2 - m1) + (d2 - d1) / 30);
  }
  const perMonth = monthsLeft && monthsLeft > 0 ? gap / monthsLeft : null;
  return {
    gap,
    monthsLeft: monthsLeft == null ? null : Math.round(monthsLeft * 10) / 10,
    perMonth: perMonth == null ? null : Math.round(perMonth * 100) / 100,
    perWeek: perMonth == null ? null : Math.round((perMonth / (52 / 12)) * 100) / 100,
    overdue: monthsLeft === 0 && gap > 0,
    progress: goalProgress(g),
  };
}
