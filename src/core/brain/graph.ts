import type { KnowledgeLink, LinkEntity } from '../types.ts';
import type { BrainData } from './search.ts';
import { norm } from './search.ts';

/**
 * Mapa Neural: cada nó é um registro real. As arestas vêm de:
 *  • vínculos gravados no banco (projeto da tarefa, empresa do projeto, empresa da nota…) → confirmadas;
 *  • conexões manuais (knowledge_links confirmadas) → confirmadas;
 *  • menções do nome de uma empresa/projeto no texto → SUGERIDAS (o usuário pode confirmar ou rejeitar).
 */
export interface GraphNode {
  id: string; // `${type}:${uuid}`
  type: LinkEntity | 'root';
  label: string;
  link: string | null;
  weight: number;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  status: 'confirmed' | 'suggested';
  relation: string;
  origin: 'schema' | 'manual' | 'rule' | 'ai';
  linkId?: string;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

const key = (t: string, id: string) => `${t}:${id}`;

export function buildGraph(d: BrainData, links: KnowledgeLink[] = [], opts: { maxNotes?: number; includeSuggestions?: boolean } = {}): Graph {
  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const add = (n: GraphNode) => nodes.set(n.id, n);
  const connect = (a: string, b: string, status: GraphEdge['status'], relation: string, origin: GraphEdge['origin'], linkId?: string) => {
    if (!nodes.has(a) || !nodes.has(b) || a === b) return;
    const id = [a, b].sort().join('|');
    const prev = edges.get(id);
    if (prev && prev.status === 'confirmed') return;
    edges.set(id, { id, source: a, target: b, status, relation, origin, linkId });
  };

  add({ id: 'root', type: 'root', label: 'JARVIS', link: null, weight: 6 });
  for (const c of d.companies) add({ id: key('company', c.id), type: 'company', label: c.name, link: `/cerebro/empresas/${c.id}`, weight: 4 });
  for (const p of d.projects) add({ id: key('project', p.id), type: 'project', label: p.name, link: `/projetos?id=${p.id}`, weight: 3 });
  for (const x of d.decisions) add({ id: key('decision', x.id), type: 'decision', label: x.title, link: `/cerebro/decisoes?id=${x.id}`, weight: 2 });
  for (const g of d.goals.filter((g) => g.status === 'active')) add({ id: key('goal', g.id), type: 'goal', label: g.title, link: '/vida', weight: 2 });
  const notes = d.notes.filter((n) => !n.deleted_at).slice(0, opts.maxNotes ?? 300);
  for (const n of notes) add({ id: key('note', n.id), type: 'note', label: n.title || 'Sem título', link: `/notas?id=${n.id}`, weight: 1 });
  for (const m of d.memories.filter((m) => m.company_id && !m.superseded_at)) add({ id: key('memory', m.id), type: 'memory', label: m.content, link: '/cerebro/memorias', weight: 1 });
  // Tarefas só entram quando ligadas a um projeto (evita poluir o mapa).
  for (const t of d.tasks.filter((t) => t.project_id && t.status !== 'done' && t.status !== 'cancelled').slice(0, 300)) add({ id: key('task', t.id), type: 'task', label: t.title, link: `/tarefas?id=${t.id}`, weight: 1 });

  // Vínculos do próprio banco (confirmados)
  for (const c of d.companies) connect('root', key('company', c.id), 'confirmed', 'empresa', 'schema');
  for (const p of d.projects) connect(p.company_id ? key('company', p.company_id) : 'root', key('project', p.id), 'confirmed', 'projeto', 'schema');
  for (const n of notes) {
    if (n.project_id) connect(key('project', n.project_id), key('note', n.id), 'confirmed', 'nota', 'schema');
    if (n.company_id) connect(key('company', n.company_id), key('note', n.id), 'confirmed', 'nota', 'schema');
  }
  for (const x of d.decisions) {
    if (x.project_id) connect(key('project', x.project_id), key('decision', x.id), 'confirmed', 'decisão', 'schema');
    if (x.company_id) connect(key('company', x.company_id), key('decision', x.id), 'confirmed', 'decisão', 'schema');
    if (!x.project_id && !x.company_id) connect('root', key('decision', x.id), 'confirmed', 'decisão', 'schema');
  }
  for (const g of d.goals) if (g.status === 'active') connect(g.company_id ? key('company', g.company_id) : 'root', key('goal', g.id), 'confirmed', 'meta', 'schema');
  for (const m of d.memories) if (m.company_id) connect(key('company', m.company_id), key('memory', m.id), 'confirmed', 'memória', 'schema');
  for (const t of d.tasks) if (t.project_id) connect(key('project', t.project_id), key('task', t.id), 'confirmed', 'tarefa', 'schema');

  // Conexões manuais
  for (const l of links) {
    if (l.status === 'rejected') continue;
    connect(key(l.source_type, l.source_id), key(l.target_type, l.target_id), l.status === 'confirmed' ? 'confirmed' : 'suggested', l.relation, l.origin === 'manual' ? 'manual' : l.origin, l.id);
  }

  // Sugestões por menção de nome (não gravadas até o usuário confirmar)
  if (opts.includeSuggestions !== false) {
    const rejected = new Set(links.filter((l) => l.status === 'rejected').map((l) => [key(l.source_type, l.source_id), key(l.target_type, l.target_id)].sort().join('|')));
    const named = [
      ...d.companies.map((c) => ({ id: key('company', c.id), name: norm(c.name) })),
      ...d.projects.map((p) => ({ id: key('project', p.id), name: norm(p.name) })),
    ].filter((x) => x.name.length >= 4);
    for (const n of notes) {
      const text = norm(`${n.title} ${n.content_text}`);
      for (const x of named) {
        const eid = [key('note', n.id), x.id].sort().join('|');
        if (edges.has(eid) || rejected.has(eid)) continue;
        if (new RegExp(`(^|[^a-z0-9])${x.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(text)) connect(key('note', n.id), x.id, 'suggested', 'menciona', 'rule');
      }
    }
  }

  // Notas soltas ligam-se ao centro para não ficarem perdidas no mapa.
  const linked = new Set<string>();
  for (const e of edges.values()) {
    linked.add(e.source);
    linked.add(e.target);
  }
  for (const n of nodes.values()) if (n.id !== 'root' && !linked.has(n.id)) connect('root', n.id, 'confirmed', 'item', 'schema');

  return { nodes: [...nodes.values()], edges: [...edges.values()] };
}

export function neighbors(g: Graph, id: string): { node: GraphNode; edge: GraphEdge }[] {
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  return g.edges
    .filter((e) => e.source === id || e.target === id)
    .map((e) => ({ node: byId.get(e.source === id ? e.target : e.source)!, edge: e }))
    .filter((x) => x.node);
}

export function parseNodeId(id: string): { type: LinkEntity; id: string } | null {
  const i = id.indexOf(':');
  if (i < 0) return null;
  return { type: id.slice(0, i) as LinkEntity, id: id.slice(i + 1) };
}
