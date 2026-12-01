import type { CalendarEvent, Decision, Goal, Note, Project, Task } from '../types.ts';
import { PRIORITY_WEIGHT } from '../types.ts';
import { goalProgress } from './lifeScore.ts';

/**
 * "O Que Fazer Agora" e "Radar de Atenção" — regras determinísticas e explicáveis, sem custo de IA.
 * Cada item informa a origem e o motivo; nada é inventado.
 */
export interface NowAction {
  id: string;
  title: string;
  reason: string;
  score: number;
  link: string;
  kind: 'task' | 'event' | 'decision' | 'goal' | 'security';
}

export interface PriorityInput {
  now: Date;
  today: string; // YYYY-MM-DD local
  tasks: Task[];
  events: { event: CalendarEvent; start: Date; end: Date }[];
  goals?: Goal[];
  decisions?: Decision[];
  notes?: Pick<Note, 'id' | 'title' | 'has_secret' | 'deleted_at'>[];
  projects?: Project[];
}

const HOUR = 3_600_000;

export function whatToDoNow(i: PriorityInput, max = 3): NowAction[] {
  const out: NowAction[] = [];
  const goalProjects = new Set((i.projects ?? []).filter((p) => p.status === 'active' && (p.priority === 'high' || p.priority === 'urgent')).map((p) => p.id));

  // Compromisso começando em breve vence qualquer tarefa.
  for (const e of i.events) {
    const mins = (e.start.getTime() - i.now.getTime()) / 60000;
    if (mins >= -5 && mins <= 90)
      out.push({ id: `ev:${e.event.id}:${e.start.toISOString()}`, kind: 'event', title: `Preparar-se: ${e.event.title}`, reason: mins <= 0 ? 'Está começando agora.' : `Começa em ${Math.round(mins)} min — não pode ser movido automaticamente.`, score: 100 - mins / 3, link: `/agenda?id=${e.event.id}` });
  }

  for (const t of i.tasks) {
    if (t.deleted_at || t.status === 'done' || t.status === 'cancelled') continue;
    const due = t.due_at ? new Date(t.due_at) : null;
    const hours = due ? (due.getTime() - i.now.getTime()) / HOUR : null;
    let score = PRIORITY_WEIGHT[t.priority] * 10;
    const why: string[] = [];
    if (hours != null && hours < 0) {
      score += 30 + Math.min(20, -hours / 24);
      why.push(`atrasada desde ${due!.toLocaleDateString('pt-BR')}`);
    } else if (hours != null && hours <= 24) {
      score += 25 - hours / 2;
      why.push(t.all_day ? 'vence hoje' : `vence em ${Math.max(1, Math.round(hours))}h`);
    } else if (hours != null && hours <= 72) {
      score += 8;
      why.push('vence nos próximos 3 dias');
    } else if (!due) {
      score -= 5;
    } else continue; // prazo distante: não disputa o "agora"
    if (t.priority === 'urgent' || t.priority === 'high') why.push(`prioridade ${t.priority === 'urgent' ? 'urgente' : 'alta'}`);
    if (t.status === 'in_progress') {
      score += 6;
      why.push('já está em andamento');
    }
    if (t.project_id && goalProjects.has(t.project_id)) {
      score += 8;
      why.push('ligada a um projeto prioritário');
    }
    if (!why.length) continue;
    out.push({ id: `task:${t.id}`, kind: 'task', title: t.title, reason: capitalize(why.join(', ')) + '.', score, link: `/tarefas?id=${t.id}` });
  }

  for (const d of i.decisions ?? []) {
    if (d.review_on && d.review_on <= i.today && d.status !== 'reviewed' && d.status !== 'reverted')
      out.push({ id: `dec:${d.id}`, kind: 'decision', title: `Revisar a decisão: ${d.title}`, reason: 'A data de revisão que você definiu chegou. Registrar o resultado ajuda a aprender com decisões passadas.', score: 22, link: `/cerebro/decisoes?id=${d.id}` });
  }

  const secrets = (i.notes ?? []).filter((n) => n.has_secret && !n.deleted_at);
  if (secrets.length)
    out.push({ id: 'sec:notes', kind: 'security', title: `Mover ${secrets.length} credencial(is) para o Cofre`, reason: 'Há senhas ou tokens visíveis em notas comuns. Mova para o Cofre e troque as chaves expostas.', score: 34, link: '/cerebro/cofre' });

  return out.sort((a, b) => b.score - a.score).slice(0, max);
}

export interface AttentionItem {
  id: string;
  severity: 'info' | 'warning' | 'critical';
  title: string;
  source: string;
  action: { label: string; link: string };
}

export function attentionRadar(i: PriorityInput & { budgetBalance?: number | null }): AttentionItem[] {
  const out: AttentionItem[] = [];
  const overdue = i.tasks.filter((t) => !t.deleted_at && (t.status === 'todo' || t.status === 'in_progress') && t.due_at && new Date(t.due_at) < i.now && !t.all_day);
  const overdueAllDay = i.tasks.filter((t) => !t.deleted_at && (t.status === 'todo' || t.status === 'in_progress') && t.all_day && t.due_at && t.due_at.slice(0, 10) < i.today);
  const late = [...overdue, ...overdueAllDay];
  if (late.length) out.push({ id: 'tasks:overdue', severity: late.length > 3 ? 'critical' : 'warning', title: `${late.length} tarefa(s) atrasada(s)`, source: 'Tarefas', action: { label: 'Ver atrasadas', link: '/tarefas' } });

  // Conflito de agenda: compromissos sobrepostos no dia.
  const evs = [...i.events].filter((e) => !e.event.all_day).sort((a, b) => a.start.getTime() - b.start.getTime());
  for (let k = 1; k < evs.length; k++) {
    if (evs[k].start < evs[k - 1].end) {
      out.push({ id: `conflict:${evs[k - 1].event.id}:${evs[k].event.id}`, severity: 'warning', title: `Conflito: “${evs[k - 1].event.title}” e “${evs[k].event.title}” se sobrepõem`, source: 'Agenda', action: { label: 'Abrir agenda', link: '/agenda' } });
    }
  }

  for (const p of i.projects ?? []) {
    if (!p.deleted_at && p.due_date && p.due_date < i.today && (p.status === 'active' || p.status === 'planning'))
      out.push({ id: `proj:${p.id}`, severity: 'warning', title: `Projeto “${p.name}” passou do prazo (${fmtDate(p.due_date)})`, source: 'Projetos', action: { label: 'Abrir projeto', link: `/projetos?id=${p.id}` } });
  }

  for (const g of i.goals ?? []) {
    if (g.status !== 'active' || !g.due_date || g.target == null) continue;
    const prog = goalProgress(g);
    const start = g.created_at.slice(0, 10);
    const total = daysBetween(start, g.due_date);
    const elapsed = daysBetween(start, i.today);
    if (prog == null || total <= 0) continue;
    const expected = Math.min(1, elapsed / total);
    if (expected - prog > 0.15)
      out.push({ id: `goal:${g.id}`, severity: g.due_date < i.today ? 'critical' : 'warning', title: `Meta “${g.title}” abaixo do ritmo (${Math.round(prog * 100)}% feito, esperado ~${Math.round(expected * 100)}%)`, source: 'Metas', action: { label: 'Ver plano', link: '/vida' } });
  }

  if (i.budgetBalance != null && i.budgetBalance < 0)
    out.push({ id: 'budget:deficit', severity: 'critical', title: `Orçamento com déficit projetado de ${(-i.budgetBalance).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}/mês`, source: 'Finanças', action: { label: 'Revisar orçamento', link: '/vida#financas' } });

  const secrets = (i.notes ?? []).filter((n) => n.has_secret && !n.deleted_at);
  if (secrets.length) out.push({ id: 'sec:notes', severity: 'critical', title: `${secrets.length} nota(s) com possível senha ou token exposto`, source: 'Guardian', action: { label: 'Proteger no Cofre', link: '/cerebro/cofre' } });

  const pendingReview = (i.decisions ?? []).filter((d) => d.review_on && d.review_on <= i.today && d.status !== 'reviewed' && d.status !== 'reverted');
  if (pendingReview.length) out.push({ id: 'dec:review', severity: 'info', title: `${pendingReview.length} decisão(ões) aguardando revisão de resultado`, source: 'Diário de decisões', action: { label: 'Revisar', link: '/cerebro/decisoes' } });

  const rank = { critical: 0, warning: 1, info: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86_400_000);
}
function fmtDate(k: string) {
  const [y, m, d] = k.split('-');
  return `${d}/${m}/${y}`;
}
function capitalize(s: string) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
