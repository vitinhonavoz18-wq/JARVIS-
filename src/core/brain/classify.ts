import type { BrainKind, Company, Project } from '../types.ts';
import { norm, tokenize } from './search.ts';
import { hasSecret } from './secrets.ts';

/**
 * Organização automática de capturas (sem custo de IA): sugere tipo, empresa, projeto, título e etiquetas.
 * Tudo é SUGESTÃO exibida ao usuário — nada é aplicado sem ele ver.
 */
export interface Suggestion {
  kind: BrainKind;
  kindReason: string;
  companyId: string | null;
  projectId: string | null;
  title: string;
  tags: string[];
  url: string | null;
  hasSecret: boolean;
  dates: string[];
}

const RULES: { kind: BrainKind; re: RegExp; reason: string }[] = [
  { kind: 'decision', re: /\b(decidi|decidimos|decisao|ficou decidido|vamos seguir com|optamos|definimos que)\b/, reason: 'menciona uma decisão' },
  { kind: 'meeting', re: /\b(reuniao|ata|pauta|participantes|call com|encontro com)\b/, reason: 'parece o registro de uma reunião' },
  { kind: 'document', re: /\b(contrato|clausula|vigencia|aditivo|nota fiscal|boleto|proposta comercial|pdf)\b/, reason: 'parece um documento' },
  { kind: 'finance', re: /\b(r\$|reais|faturamento|despesa|receita|fluxo de caixa|orcamento|pagamento|fatura)\b/, reason: 'tem informações financeiras' },
  { kind: 'strategy', re: /\b(estrategia|plano de acao|funil|posicionamento|campanha|meta de|crescimento)\b/, reason: 'descreve uma estratégia' },
  { kind: 'study', re: /\b(aprendi|estudar|estudei|aula|curso|resumo do livro|conceito|capitulo)\b/, reason: 'parece material de estudo' },
  { kind: 'idea', re: /\b(ideia|e se|poderiamos|seria legal|insight|brainstorm)\b/, reason: 'parece uma ideia' },
  { kind: 'conversation', re: /\b(whatsapp|me disse|conversei|mensagem de|ele falou|ela falou|respondeu)\b/, reason: 'parece uma conversa' },
  { kind: 'contact', re: /\b(telefone|celular|e-?mail|contato de|whats do)\b/, reason: 'tem dados de contato' },
];

export function classifyCapture(text: string, companies: Pick<Company, 'id' | 'name'>[], projects: Pick<Project, 'id' | 'name' | 'company_id'>[]): Suggestion {
  const n = norm(text);
  const urlMatch = text.match(/https?:\/\/[^\s<>"]+/);
  let kind: BrainKind = 'note';
  let kindReason = 'anotação comum';
  for (const r of RULES) {
    if (r.re.test(n)) {
      kind = r.kind;
      kindReason = r.reason;
      break;
    }
  }
  if (kind === 'note' && urlMatch && text.trim().length - urlMatch[0].length < 40) {
    kind = 'link';
    kindReason = 'é principalmente um link';
  }
  const has = (name: string) => {
    const x = norm(name).trim();
    return x.length >= 2 && new RegExp(`(^|[^a-z0-9])${x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(n);
  };
  const project = [...projects].sort((a, b) => b.name.length - a.name.length).find((p) => has(p.name)) ?? null;
  const company = [...companies].sort((a, b) => b.name.length - a.name.length).find((c) => has(c.name)) ?? null;

  const firstLine = text.replace(urlMatch?.[0] ?? '', '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const title = (firstLine.length > 70 ? firstLine.slice(0, 67).replace(/\s+\S*$/, '') + '…' : firstLine) || (urlMatch ? new URL(urlMatch[0]).hostname : 'Captura');

  const STOP = new Set(['para', 'como', 'sobre', 'que', 'com', 'uma', 'mais', 'isso', 'esse', 'essa', 'pelo', 'pela', 'quando', 'porque', 'tambem', 'ainda', 'depois', 'antes', 'muito', 'precisamos', 'preciso', 'fazer', 'vamos']);
  const freq = new Map<string, number>();
  for (const t of tokenize(text)) if (t.length >= 5 && !STOP.has(t) && !/^\d+$/.test(t) && !t.startsWith('http')) freq.set(t, (freq.get(t) ?? 0) + 1);
  const tags = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t]) => t);

  const dates = [...text.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g)].map((m) => m[0]).slice(0, 5);
  return {
    kind, kindReason,
    companyId: company?.id ?? (project?.company_id ?? null),
    projectId: project?.id ?? null,
    title, tags, url: urlMatch?.[0] ?? null, hasSecret: hasSecret(text), dates,
  };
}

export const KIND_LABEL: Record<BrainKind, string> = {
  note: 'Anotação', idea: 'Ideia', decision: 'Decisão', study: 'Estudo', strategy: 'Estratégia', link: 'Link salvo', meeting: 'Reunião',
  document: 'Documento', conversation: 'Conversa', capture: 'Captura', finance: 'Financeiro', contact: 'Contato',
};
