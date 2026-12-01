import type { CalendarEvent, Company, Decision, Goal, Note, Project, Task, UserMemory, BrainKind } from '../types.ts';
import type { Repo } from '../data/repo.ts';
import { stripAccents } from '../data/repo.ts';
import { redactSecrets } from './secrets.ts';

/**
 * Busca universal do Meu Cérebro — pesquisa híbrida local:
 *  • relevância por termos (BM25) com radicais em português e sinônimos;
 *  • correspondência aproximada (prefixos e pequenos erros de digitação);
 *  • filtros entendidos na própria frase ("mês passado", "semana passada", nome da empresa, tipo de item).
 * Funciona sem custo de IA, no Modo Local e na nuvem. Cada resultado aponta a fonte original.
 * Credenciais nunca aparecem nos trechos.
 */
export type HitType = 'note' | 'task' | 'event' | 'project' | 'memory' | 'decision' | 'company' | 'goal';

export interface BrainDoc {
  type: HitType;
  id: string;
  title: string;
  body: string;
  date: string | null;
  companyId: string | null;
  projectId: string | null;
  kind?: BrainKind;
  tags: string[];
  link: string;
}

export interface BrainHit extends BrainDoc {
  score: number;
  snippet: string;
  matched: string[];
  companyName: string | null;
}

export interface SearchFilters {
  types?: HitType[];
  kinds?: BrainKind[];
  companyId?: string | null;
  projectId?: string | null;
  from?: string; // ISO
  to?: string; // ISO (exclusivo)
  tag?: string;
}

export interface ParsedQuery {
  terms: string[];
  filters: SearchFilters;
  understood: string[];
}

const STOP = new Set(
  'a o as os um uma uns umas de da do das dos em no na nos nas por para pra pro com sem que qual quais quando onde como e ou se me te mim meu minha meus minhas seu sua seus suas nosso nossa isso isto aquele aquela aqueles aquelas aquilo esse essa esses essas este esta estes estas ja foi foram era eram ser estar estao esta sao tem tenho tive teve tinha ha sobre ate entre mais menos muito pouco todo toda todos todas tudo algo alguma algum jarvis encontre encontrar ache achar mostre mostrar mostra liste listar quero queria preciso busque buscar procure procurar pesquise pesquisar ver veja informacoes informacao relacionadas relacionados relacionado relacionada assunto coisa coisas ultimo ultima ultimos ultimas passado passada semana mes ano ontem hoje dia dias meses anos naquela naquele daquele daquela nessa nesse dele dela eles elas eu voce fiz fizemos tivemos assinei estudei definimos ficou decidido falamos'.split(' '),
);

/** Sinônimos e conceitos próximos (forma normalizada → equivalentes). */
const SYNONYMS: Record<string, string[]> = {
  contrato: ['acordo', 'termo', 'aditivo'],
  reuniao: ['encontro', 'call', 'meeting', 'ata'],
  custo: ['despesa', 'gasto', 'custos', 'despesas', 'gastos'],
  despesa: ['custo', 'gasto'],
  gasto: ['custo', 'despesa'],
  comissao: ['comissoes', 'percentual', 'repasse'],
  afiliado: ['afiliados', 'parceiro', 'indicacao'],
  ideia: ['ideias', 'insight', 'sugestao'],
  decisao: ['decisoes', 'decidimos', 'definido', 'definimos'],
  cliente: ['clientes', 'comprador', 'lead'],
  planilha: ['tabela', 'excel', 'csv'],
  ia: ['inteligencia', 'artificial', 'ai', 'llm'],
  inteligencia: ['ia', 'ai'],
  estrategia: ['estrategias', 'plano', 'tatica'],
  conversa: ['mensagem', 'chat', 'whatsapp'],
  negocio: ['negocios', 'empresa', 'empreendimento'],
  venda: ['vendas', 'comercial', 'faturamento'],
  financeiro: ['financas', 'dinheiro', 'orcamento'],
};

/** Palavras que indicam o tipo de item procurado. */
const KIND_HINTS: Record<string, { kinds?: BrainKind[]; types?: HitType[] }> = {
  contrato: { kinds: ['document'] },
  documento: { kinds: ['document'] },
  documentos: { kinds: ['document'] },
  pdf: { kinds: ['document'] },
  planilha: { kinds: ['document', 'finance'] },
  ideia: { kinds: ['idea'] },
  ideias: { kinds: ['idea'] },
  reuniao: { kinds: ['meeting'], types: ['event'] },
  conversa: { kinds: ['conversation'] },
  decisao: { kinds: ['decision'], types: ['decision'] },
  decisoes: { kinds: ['decision'], types: ['decision'] },
  estudei: { kinds: ['study'] },
  estudo: { kinds: ['study'] },
  estudos: { kinds: ['study'] },
  link: { kinds: ['link'] },
  links: { kinds: ['link'] },
  estrategia: { kinds: ['strategy'] },
  estrategias: { kinds: ['strategy'] },
  meta: { types: ['goal'] },
  metas: { types: ['goal'] },
  tarefa: { types: ['task'] },
  tarefas: { types: ['task'] },
  projeto: { types: ['project'] },
  projetos: { types: ['project'] },
  memoria: { types: ['memory'] },
};

export function norm(s: string): string {
  return stripAccents(s).toLowerCase();
}

/** Radical simples para português (plural e sufixos comuns). */
export function stem(w: string): string {
  if (w.length <= 3) return w;
  const rules: [RegExp, string][] = [
    [/(coes|soes)$/, 'cao'], [/oes$/, 'ao'], [/aes$/, 'ao'], [/ais$/, 'al'], [/eis$/, 'el'], [/ois$/, 'ol'],
    [/mente$/, ''], [/(acao|icao)$/, 'a'], [/ncias?$/, 'nc'], [/idades?$/, 'idad'],
    [/res$/, 'r'], [/zes$/, 'z'], [/ns$/, 'm'], [/s$/, ''],
  ];
  for (const [re, rep] of rules) if (re.test(w)) return w.replace(re, rep);
  return w;
}

export function tokenize(s: string): string[] {
  return norm(s).split(/[^a-z0-9%]+/).filter((t) => t.length > 1 || /\d/.test(t));
}

function addMonths(d: Date, n: number) {
  const x = new Date(d);
  x.setUTCMonth(x.getUTCMonth() + n);
  return x;
}
const MONTHS = ['janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

/** Entende filtros escritos em linguagem natural. Datas em UTC aproximado ao dia local. */
export function parseQuery(query: string, now: Date, companies: Pick<Company, 'id' | 'name'>[] = []): ParsedQuery {
  const q = norm(query);
  const filters: SearchFilters = {};
  const understood: string[] = [];
  const startOfDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const today = startOfDay(now);
  const day = 86_400_000;

  let m: RegExpMatchArray | null;
  if (/\bontem\b/.test(q)) {
    filters.from = new Date(today.getTime() - day).toISOString();
    filters.to = today.toISOString();
    understood.push('ontem');
  } else if (/\bhoje\b/.test(q)) {
    filters.from = today.toISOString();
    filters.to = new Date(today.getTime() + day).toISOString();
    understood.push('hoje');
  } else if (/semana passada/.test(q)) {
    const dow = today.getUTCDay();
    const thisMonday = new Date(today.getTime() - ((dow + 6) % 7) * day);
    filters.from = new Date(thisMonday.getTime() - 7 * day).toISOString();
    filters.to = thisMonday.toISOString();
    understood.push('semana passada');
  } else if (/(esta|nesta|essa) semana/.test(q)) {
    const dow = today.getUTCDay();
    filters.from = new Date(today.getTime() - ((dow + 6) % 7) * day).toISOString();
    understood.push('esta semana');
  } else if (/mes passado/.test(q)) {
    const first = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
    filters.from = addMonths(first, -1).toISOString();
    filters.to = first.toISOString();
    understood.push('mês passado');
  } else if (/(este|neste|esse) mes/.test(q)) {
    filters.from = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)).toISOString();
    understood.push('este mês');
  } else if ((m = q.match(/ultim[oa]s? (\d{1,3}) (dias?|semanas?|mes(?:es)?)/))) {
    const n = Number(m[1]);
    const unit = m[2].startsWith('dia') ? 1 : m[2].startsWith('semana') ? 7 : 30;
    filters.from = new Date(today.getTime() - n * unit * day).toISOString();
    understood.push(`últimos ${n} ${m[2]}`);
  } else if ((m = q.match(/\bem (janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\b/))) {
    const idx = MONTHS.indexOf(m[1]);
    const year = idx > today.getUTCMonth() ? today.getUTCFullYear() - 1 : today.getUTCFullYear();
    filters.from = new Date(Date.UTC(year, idx, 1)).toISOString();
    filters.to = new Date(Date.UTC(year, idx + 1, 1)).toISOString();
    understood.push(`${m[1]} de ${year}`);
  }

  // Empresa citada na frase (o nome mais longo vence: "TG Baterias" antes de "Baterias").
  let qRest = q;
  const sorted = [...companies].sort((a, b) => b.name.length - a.name.length);
  for (const c of sorted) {
    const n = norm(c.name).trim();
    if (n.length >= 2 && new RegExp(`(^|[^a-z0-9])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(qRest)) {
      filters.companyId = c.id;
      understood.push(`empresa ${c.name}`);
      qRest = qRest.replace(n, ' ');
      break;
    }
  }

  const words = tokenize(qRest);
  const kinds = new Set<BrainKind>();
  const types = new Set<HitType>();
  for (const w of words) {
    const h = KIND_HINTS[w];
    if (h) {
      h.kinds?.forEach((k) => kinds.add(k));
      h.types?.forEach((t) => types.add(t));
    }
  }
  if (kinds.size || types.size) understood.push('tipo de item');
  const terms = [...new Set(words.filter((w) => !STOP.has(w)))];
  // Dicas de tipo viram preferência (boost), não filtro rígido — evita esconder resultados.
  return { terms, filters: { ...filters, ...(kinds.size ? { kinds: [...kinds] } : {}), ...(types.size ? { types: [...types] } : {}) }, understood };
}

interface Indexed {
  doc: BrainDoc;
  tf: Map<string, number>;
  len: number;
  titleStems: Set<string>;
  normText: string;
}

export interface BrainIndex {
  docs: Indexed[];
  df: Map<string, number>;
  avgLen: number;
  companies: Map<string, string>;
}

export function buildIndex(docs: BrainDoc[], companies: Pick<Company, 'id' | 'name'>[] = []): BrainIndex {
  const df = new Map<string, number>();
  const indexed = docs.map((doc) => {
    const titleToks = tokenize(doc.title).map(stem);
    const bodyToks = tokenize(`${doc.body} ${doc.tags.join(' ')}`).map(stem);
    const tf = new Map<string, number>();
    for (const t of titleToks) tf.set(t, (tf.get(t) ?? 0) + 3); // título pesa mais
    for (const t of bodyToks) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
    return { doc, tf, len: titleToks.length * 3 + bodyToks.length, titleStems: new Set(titleToks), normText: norm(`${doc.title} ${doc.body}`) };
  });
  const avgLen = indexed.reduce((a, d) => a + d.len, 0) / Math.max(1, indexed.length);
  return { docs: indexed, df, avgLen, companies: new Map(companies.map((c) => [c.id, c.name])) };
}

/** Distância de edição limitada (para tolerar pequenos erros de digitação). */
function closeEnough(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1 || a.length < 5) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (i === a.length && i === b.length) return true;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
}

function expand(term: string): string[] {
  return [term, ...(SYNONYMS[term] ?? [])];
}

export function searchIndex(index: BrainIndex, parsed: ParsedQuery, extra: SearchFilters = {}, limit = 30): BrainHit[] {
  const f = { ...parsed.filters, ...extra };
  const N = index.docs.length || 1;
  const k1 = 1.2;
  const b = 0.75;
  const vocab = [...index.df.keys()];
  // Cada termo da pergunta vira um grupo de radicais equivalentes (exato, sinônimo, aproximado).
  const groups = parsed.terms.map((term) => {
    const exact = new Set(expand(term).map(stem));
    const fuzzy = new Set<string>();
    const s = stem(term);
    if (s.length >= 4) for (const v of vocab) if (!exact.has(v) && (v.startsWith(s) || closeEnough(v, s))) fuzzy.add(v);
    return { term, exact, fuzzy };
  });

  const out: BrainHit[] = [];
  for (const d of index.docs) {
    const doc = d.doc;
    if (extra.types?.length && !extra.types.includes(doc.type)) continue;
    if (extra.kinds?.length && !(doc.type === 'note' && extra.kinds.includes(doc.kind ?? 'note'))) continue;
    // Empresa: vínculo gravado OU menção explícita do nome no texto.
    if (f.companyId && doc.companyId !== f.companyId && !(doc.type === 'company' && doc.id === f.companyId)) {
      const cname = index.companies.get(f.companyId);
      if (!cname || !d.normText.includes(norm(cname))) continue;
    }
    if (f.projectId && doc.projectId !== f.projectId && !(doc.type === 'project' && doc.id === f.projectId)) continue;
    if (f.tag && !doc.tags.map(norm).includes(norm(f.tag))) continue;
    if ((f.from || f.to) && (!doc.date || (f.from && doc.date < f.from) || (f.to && doc.date >= f.to))) continue;

    let score = 0;
    const matched: string[] = [];
    for (const g of groups) {
      let best = 0;
      for (const [stems, weight] of [[g.exact, 1], [g.fuzzy, 0.55]] as const) {
        for (const t of stems) {
          const tf = d.tf.get(t);
          if (!tf) continue;
          const idf = Math.log(1 + (N - (index.df.get(t) ?? 0) + 0.5) / ((index.df.get(t) ?? 0) + 0.5));
          const s = idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * d.len) / index.avgLen))) * weight;
          if (s > best) best = s;
        }
      }
      if (best > 0) {
        score += best;
        matched.push(g.term);
      }
    }
    const noTerms = groups.length === 0;
    if (!noTerms && score === 0) continue;
    if (noTerms && !(f.companyId || f.from || f.projectId || f.tag || f.kinds || f.types)) continue;
    // Cobertura: resultados que contêm todos os termos sobem.
    if (groups.length > 1) score *= 0.5 + matched.length / groups.length / 2;
    // Frase exata
    const phrase = parsed.terms.join(' ');
    if (parsed.terms.length > 1 && d.normText.includes(phrase)) score *= 1.4;
    // Preferências de tipo vindas da frase
    if (f.kinds?.length && doc.type === 'note' && f.kinds.includes(doc.kind ?? 'note')) score *= 1.5;
    if (f.types?.length && f.types.includes(doc.type)) score *= 1.4;
    if (noTerms) score = 1;
    out.push({ ...doc, score, matched, snippet: snippet(doc.body || doc.title, matched), companyName: doc.companyId ? index.companies.get(doc.companyId) ?? null : null });
  }
  return out.sort((a, b) => b.score - a.score || (b.date ?? '').localeCompare(a.date ?? '')).slice(0, limit);
}

/** Trecho em torno do primeiro termo encontrado, com credenciais ocultas. */
export function snippet(text: string, terms: string[], size = 180): string {
  const safe = redactSecrets(text.replace(/\s+/g, ' ').trim());
  if (!terms.length) return safe.slice(0, size);
  const n = norm(safe);
  let pos = -1;
  for (const t of terms) {
    const s = stem(t);
    const i = n.search(new RegExp(`\\b${s.replace(/[^a-z0-9]/g, '')}`));
    if (i >= 0 && (pos < 0 || i < pos)) pos = i;
  }
  if (pos < 0) return safe.slice(0, size);
  const start = Math.max(0, pos - 60);
  return (start > 0 ? '…' : '') + safe.slice(start, start + size) + (start + size < safe.length ? '…' : '');
}

export interface BrainData {
  notes: Note[];
  tasks: Task[];
  events: CalendarEvent[];
  projects: Project[];
  memories: UserMemory[];
  decisions: Decision[];
  companies: Company[];
  goals: Goal[];
}

export async function loadBrainData(repo: Repo): Promise<BrainData> {
  const [notes, tasks, events, projects, memories, decisions, companies, goals] = await Promise.all([
    repo.table('notes').list({ isNull: ['deleted_at'], order: [{ field: 'updated_at', asc: false }], limit: 5000 }),
    repo.table('tasks').list({ isNull: ['deleted_at'], order: [{ field: 'updated_at', asc: false }], limit: 3000 }),
    repo.table('calendar_events').list({ isNull: ['deleted_at'], order: [{ field: 'start_at', asc: false }], limit: 3000 }),
    repo.table('projects').list({ isNull: ['deleted_at'] }),
    repo.table('user_memories').list({ eq: { active: true } }),
    repo.table('decisions').list({ order: [{ field: 'decided_on', asc: false }] }).catch(() => [] as Decision[]),
    repo.table('companies').list({ order: [{ field: 'name', asc: true }] }).catch(() => [] as Company[]),
    repo.table('goals').list({}).catch(() => [] as Goal[]),
  ]);
  return { notes, tasks, events, projects, memories, decisions, companies, goals };
}

export function toDocs(d: BrainData): BrainDoc[] {
  const projectCompany = new Map(d.projects.map((p) => [p.id, p.company_id ?? null]));
  return [
    ...d.notes.map((n): BrainDoc => ({
      type: 'note', id: n.id, title: n.title || 'Sem título', body: [n.summary, n.content_text, n.url].filter(Boolean).join(' \n'), date: n.created_at,
      companyId: n.company_id ?? (n.project_id ? projectCompany.get(n.project_id) ?? null : null), projectId: n.project_id, kind: n.kind ?? 'note', tags: n.tags ?? [], link: `/notas?id=${n.id}`,
    })),
    ...d.tasks.map((t): BrainDoc => ({ type: 'task', id: t.id, title: t.title, body: [t.description, t.notes, t.category].filter(Boolean).join(' '), date: t.due_at ?? t.created_at, companyId: t.project_id ? projectCompany.get(t.project_id) ?? null : null, projectId: t.project_id, tags: [], link: `/tarefas?id=${t.id}` })),
    ...d.events.map((e): BrainDoc => ({ type: 'event', id: e.id, title: e.title, body: [e.description, e.location, e.participants.join(', ')].filter(Boolean).join(' '), date: e.start_at, companyId: e.project_id ? projectCompany.get(e.project_id) ?? null : null, projectId: e.project_id, tags: [], link: `/agenda?id=${e.id}` })),
    ...d.projects.map((p): BrainDoc => ({ type: 'project', id: p.id, title: p.name, body: [p.description, p.objective].filter(Boolean).join(' '), date: p.created_at, companyId: p.company_id ?? null, projectId: p.id, tags: [], link: `/projetos?id=${p.id}` })),
    ...d.memories.filter((m) => !m.superseded_at).map((m): BrainDoc => ({ type: 'memory', id: m.id, title: m.content, body: [m.category, m.context].filter(Boolean).join(' '), date: m.created_at, companyId: m.company_id ?? null, projectId: null, tags: [m.category], link: '/cerebro/memorias' })),
    ...d.decisions.map((x): BrainDoc => ({ type: 'decision', id: x.id, title: x.title, body: [x.context, x.choice, x.rationale, x.alternatives, x.expected_outcome, x.outcome].filter(Boolean).join(' \n'), date: x.decided_on + 'T12:00:00.000Z', companyId: x.company_id, projectId: x.project_id, tags: [], link: `/cerebro/decisoes?id=${x.id}` })),
    ...d.companies.map((c): BrainDoc => ({ type: 'company', id: c.id, title: c.name, body: [c.segment, c.description, c.business_model, c.objectives, c.products, c.customers, c.systems].filter(Boolean).join(' \n'), date: c.created_at, companyId: c.id, projectId: null, tags: [], link: `/cerebro/empresas/${c.id}` })),
    ...d.goals.map((g): BrainDoc => ({ type: 'goal', id: g.id, title: g.title, body: [g.metric, g.project_label, g.area_key].filter(Boolean).join(' '), date: g.created_at, companyId: g.company_id ?? null, projectId: null, tags: [], link: '/vida' })),
  ];
}

export const HIT_LABEL: Record<HitType, string> = { note: 'Nota', task: 'Tarefa', event: 'Compromisso', project: 'Projeto', memory: 'Memória', decision: 'Decisão', company: 'Empresa', goal: 'Meta' };

/** Resposta curta e fiel aos resultados — nunca afirma o que não foi encontrado. */
export function answerFromHits(query: string, hits: BrainHit[], parsed: ParsedQuery): string {
  const scope = parsed.understood.length ? ` (considerando: ${parsed.understood.join(', ')})` : '';
  if (!hits.length) return `Não encontrei nada sobre “${query.trim()}”${scope}. O JARVIS não inventa resultados — tente outras palavras ou amplie o período.`;
  const top = hits[0];
  const when = top.date ? ` de ${new Date(top.date).toLocaleDateString('pt-BR')}` : '';
  const comp = top.companyName ? `, ligado a ${top.companyName}` : '';
  return `Encontrei ${hits.length} resultado(s)${scope}. O mais relevante é ${HIT_LABEL[top.type].toLowerCase()} “${top.title}”${when}${comp}.`;
}
