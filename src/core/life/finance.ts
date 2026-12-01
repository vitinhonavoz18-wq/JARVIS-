import type { BudgetLine } from '../types.ts';

/**
 * Orçamento mensal — cálculo transparente, sem médias populacionais inventadas.
 * Diferencia: receita, despesa (consumo), investimento (patrimônio), dívida e transferência
 * (movimentação entre contas próprias, que não é gasto nem receita).
 */
export type BudgetInput = Pick<BudgetLine, 'kind' | 'name' | 'amount' | 'frequency' | 'essential' | 'active'> & { category?: string | null };

const PER_MONTH = { weekly: 52 / 12, monthly: 1, yearly: 1 / 12 } as const;

export function monthly(line: Pick<BudgetLine, 'amount' | 'frequency'>): number {
  return round2(Number(line.amount) * PER_MONTH[line.frequency]);
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export interface BudgetAnalysis {
  income: number;
  expenses: number;
  essentialExpenses: number;
  investments: number;
  debts: number;
  transfers: number;
  /** Tudo o que sai da renda no mês: despesas + dívidas + investimentos. */
  committed: number;
  /** Renda − comprometido. Negativo = déficit projetado. */
  balance: number;
  /** Percentual da renda comprometido (null sem renda cadastrada). */
  commitmentPct: number | null;
  savingsRatePct: number | null;
  debtPct: number | null;
  status: 'sem_dados' | 'deficit' | 'apertado' | 'equilibrado' | 'folga';
  findings: string[];
}

export function analyzeBudget(lines: BudgetInput[]): BudgetAnalysis {
  const act = lines.filter((l) => l.active !== false);
  const sum = (k: BudgetInput['kind'], f: (l: BudgetInput) => boolean = () => true) =>
    round2(act.filter((l) => l.kind === k && f(l)).reduce((a, l) => a + monthly(l), 0));
  const income = sum('income');
  const expenses = sum('expense');
  const essentialExpenses = sum('expense', (l) => l.essential);
  const investments = sum('investment');
  const debts = sum('debt');
  const transfers = sum('transfer');
  const committed = round2(expenses + debts + investments);
  const balance = round2(income - committed);
  const pct = (v: number) => (income > 0 ? Math.round((v / income) * 1000) / 10 : null);
  const commitmentPct = pct(committed);
  const savingsRatePct = pct(investments);
  const debtPct = pct(debts);

  const findings: string[] = [];
  let status: BudgetAnalysis['status'];
  if (!act.length) status = 'sem_dados';
  else if (income <= 0) {
    status = 'sem_dados';
    findings.push('Nenhuma receita cadastrada: não é possível calcular o comprometimento da renda.');
  } else if (balance < 0) {
    status = 'deficit';
    findings.push(`Déficit projetado de ${brl(-balance)} por mês: o comprometido (${brl(committed)}) supera a renda (${brl(income)}).`);
    if (investments > 0 && balance + investments >= 0)
      findings.push(`Sem os investimentos planejados (${brl(investments)}), as contas fechariam. Avalie reduzir o aporte ou cortar despesas não essenciais.`);
  } else if (income - committed < income * 0.05) {
    status = 'apertado';
    findings.push(`Sobram apenas ${brl(balance)} por mês (menos de 5% da renda). Qualquer imprevisto vira déficit.`);
  } else if (income - committed < income * 0.2) {
    status = 'equilibrado';
    findings.push(`Sobram ${brl(balance)} por mês após despesas, dívidas e investimentos.`);
  } else {
    status = 'folga';
    findings.push(`Sobram ${brl(balance)} por mês (${pct(balance)}% da renda) sem destino definido. Vale direcionar para metas.`);
  }
  if (income > 0 && debts > 0) findings.push(`Dívidas consomem ${debtPct}% da renda.`);
  if (income > 0 && investments === 0 && act.length) findings.push('Nenhum investimento ou reserva planejada no mês.');
  if (transfers > 0) findings.push(`${brl(transfers)} em transferências entre contas próprias não foram contados como gasto.`);
  return { income, expenses, essentialExpenses, investments, debts, transfers, committed, balance, commitmentPct, savingsRatePct, debtPct, status, findings };
}

/** Indicador de saúde financeira (0–100) com critérios explícitos; null quando faltam dados. */
export function financialHealth(a: BudgetAnalysis): { score: number | null; criteria: { label: string; points: number; max: number }[] } {
  if (a.income <= 0) return { score: null, criteria: [] };
  const criteria = [
    // Déficit zera o critério principal: gastar mais do que ganha é o sinal mais importante.
    { label: 'Renda cobre todo o comprometido', max: 40, points: a.balance >= 0 ? 40 : 0 },
    // Investir com déficit significa usar dívida ou saldo anterior: conta só a parte que cabe na renda.
    { label: 'Parte da renda vai para investimento/reserva', max: 25, points: Math.min(25, Math.round(((Math.max(0, a.investments + Math.min(0, a.balance)) / a.income) * 100 / 20) * 25)) },
    { label: 'Dívidas abaixo de 30% da renda', max: 20, points: (a.debtPct ?? 0) <= 30 ? 20 : Math.max(0, Math.round(20 * (1 - ((a.debtPct ?? 0) - 30) / 30))) },
    { label: 'Folga mensal de ao menos 5%', max: 15, points: a.balance >= a.income * 0.05 ? 15 : a.balance > 0 ? 7 : 0 },
  ];
  return { score: criteria.reduce((s, c) => s + c.points, 0), criteria };
}

/** Simulação simples com hipóteses explícitas (sem promessa de rentabilidade). */
export function simulateSavings(monthlyAmount: number, months: number, monthlyRatePct = 0): { total: number; contributed: number; assumptions: string } {
  let total = 0;
  const r = monthlyRatePct / 100;
  for (let i = 0; i < months; i++) total = total * (1 + r) + monthlyAmount;
  return {
    total: round2(total),
    contributed: round2(monthlyAmount * months),
    assumptions: `Aporte fixo de ${brl(monthlyAmount)} por ${months} meses${r ? ` e rendimento hipotético de ${monthlyRatePct}% ao mês (não garantido)` : ', sem rendimento'}.`,
  };
}

export function brl(n: number): string {
  return n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}
