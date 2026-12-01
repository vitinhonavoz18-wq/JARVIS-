import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Network, Check, X, Maximize2, ExternalLink } from 'lucide-react';
import type { LinkEntity } from '@/core/types.ts';
import { useApp, useDerived, useRows } from '@/lib/app.tsx';
import { loadBrainData } from '@/core/brain/search.ts';
import { buildGraph, neighbors, parseNodeId, type Graph, type GraphEdge, type GraphNode } from '@/core/brain/graph.ts';
import { Badge, Button, Card, EmptyState, PageHeader, Spinner, Switch } from '@/components/ui/index.tsx';
import { cn } from '@/lib/cn.ts';

const COLORS: Record<GraphNode['type'], string> = {
  root: '#00D9FF', company: '#A78BFA', project: '#3B82F6', note: '#7DD3FC', decision: '#FBBF24', goal: '#34D399', memory: '#F472B6', task: '#94A3B8', event: '#94A3B8',
};
const LABEL: Record<GraphNode['type'], string> = { root: 'JARVIS', company: 'Empresa', project: 'Projeto', note: 'Nota', decision: 'Decisão', goal: 'Meta', memory: 'Memória', task: 'Tarefa', event: 'Compromisso' };

interface SimNode extends GraphNode { x: number; y: number; vx: number; vy: number }

export default function NeuralMap() {
  const app = useApp();
  const data = useDerived(['brain-data', app.version], (repo) => loadBrainData(repo));
  const links = useRows('knowledge_links', {});
  const [types, setTypes] = useState<Set<GraphNode['type']>>(new Set(['root', 'company', 'project', 'note', 'decision', 'goal', 'memory', 'task']));
  const [suggestions, setSuggestions] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);

  const graph = useMemo<Graph | null>(() => {
    if (!data.data) return null;
    const g = buildGraph(data.data, links.data ?? [], { includeSuggestions: suggestions });
    const nodes = g.nodes.filter((n) => types.has(n.type));
    const ids = new Set(nodes.map((n) => n.id));
    return { nodes, edges: g.edges.filter((e) => ids.has(e.source) && ids.has(e.target)) };
  }, [data.data, links.data, types, suggestions]);

  const sel = graph?.nodes.find((n) => n.id === selected) ?? null;
  const near = sel && graph ? neighbors(graph, sel.id) : [];

  const decide = async (e: GraphEdge, status: 'confirmed' | 'rejected') => {
    const a = parseNodeId(e.source);
    const b = parseNodeId(e.target);
    if (!a || !b) return;
    const t = app.repo.table('knowledge_links');
    if (e.linkId) await t.update(e.linkId, { status });
    else await t.insert({ source_type: a.type as LinkEntity, source_id: a.id, target_type: b.type as LinkEntity, target_id: b.id, relation: e.relation, status, origin: 'rule' });
  };

  const counts = graph ? { nodes: graph.nodes.length, confirmed: graph.edges.filter((e) => e.status === 'confirmed').length, suggested: graph.edges.filter((e) => e.status === 'suggested').length } : null;

  return (
    <div className="space-y-4">
      <PageHeader title="Mapa Neural" subtitle="Cada ponto é um registro real. Linhas contínuas são conexões confirmadas; tracejadas são sugestões do JARVIS." />
      <div className="flex flex-wrap items-center gap-1.5">
        {(['company', 'project', 'note', 'decision', 'goal', 'memory', 'task'] as GraphNode['type'][]).map((t) => (
          <button key={t} onClick={() => setTypes((s) => { const n = new Set(s); if (n.has(t)) n.delete(t); else n.add(t); return n; })} aria-pressed={types.has(t)} className={cn('inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs cursor-pointer', types.has(t) ? 'border-white/20 text-ink' : 'border-line text-muted opacity-60')}>
            <span className="h-2 w-2 rounded-full" style={{ background: COLORS[t] }} /> {LABEL[t]}
          </button>
        ))}
        <span className="ml-auto flex items-center gap-2 text-xs text-muted">Sugestões <Switch checked={suggestions} onCheckedChange={setSuggestions} label="Mostrar conexões sugeridas" /></span>
      </div>
      {data.isLoading || !graph ? <Spinner /> : graph.nodes.length <= 1 ? (
        <Card><EmptyState icon={<Network className="h-5 w-5" />} title="O mapa ainda está vazio" text="Cadastre empresas, projetos, decisões e anotações — o mapa se forma sozinho a partir dos vínculos reais." /></Card>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
          <Card className="relative overflow-hidden p-0">
            <GraphCanvas graph={graph} selected={selected} onSelect={setSelected} />
            {counts && <p className="pointer-events-none absolute bottom-2 left-3 font-mono text-[10px] text-muted">{counts.nodes} nós · {counts.confirmed} confirmadas · {counts.suggested} sugeridas</p>}
          </Card>
          <Card className="p-4">
            {sel ? (
              <>
                <div className="flex items-start gap-2">
                  <span className="mt-1 h-3 w-3 shrink-0 rounded-full" style={{ background: COLORS[sel.type], boxShadow: `0 0 10px ${COLORS[sel.type]}` }} />
                  <div className="min-w-0 flex-1">
                    <p className="font-medium break-words">{sel.label}</p>
                    <Badge>{LABEL[sel.type]}</Badge>
                  </div>
                  {sel.link && <Link to={sel.link} className="text-cyan" aria-label="Abrir registro original"><ExternalLink className="h-4 w-4" /></Link>}
                </div>
                <p className="label-tech mt-4 mb-2">Conexões ({near.length})</p>
                <ul className="max-h-[50vh] space-y-1.5 overflow-y-auto scroll-thin">
                  {near.map(({ node, edge }) => (
                    <li key={edge.id} className="rounded-lg border border-line px-2.5 py-2 text-sm">
                      <button onClick={() => setSelected(node.id)} className="flex w-full items-center gap-2 text-left cursor-pointer">
                        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: COLORS[node.type] }} />
                        <span className="min-w-0 flex-1 truncate">{node.label}</span>
                        <span className="text-[10px] text-muted">{LABEL[node.type]}</span>
                      </button>
                      {edge.status === 'suggested' && (
                        <div className="mt-1.5 flex items-center gap-2 text-xs">
                          <span className="text-warn">Sugerida ({edge.relation})</span>
                          <Button size="sm" variant="soft" className="h-7 px-2" onClick={() => decide(edge, 'confirmed')}><Check className="h-3.5 w-3.5" /> Confirmar</Button>
                          <Button size="sm" variant="ghost" className="h-7 px-2" onClick={() => decide(edge, 'rejected')}><X className="h-3.5 w-3.5" /> Rejeitar</Button>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            ) : <p className="text-sm text-muted">Toque em um ponto para ver informações, documentos, decisões e tarefas relacionadas. Arraste para mover, use a pinça ou a roda do mouse para aproximar.</p>}
          </Card>
        </div>
      )}
    </div>
  );
}

function GraphCanvas({ graph, selected, onSelect }: { graph: Graph; selected: string | null; onSelect: (id: string | null) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const state = useRef({ nodes: [] as SimNode[], view: { x: 0, y: 0, k: 1 }, alpha: 1, raf: 0, running: false, kick: () => {}, selected: null as string | null, hover: null as string | null });
  state.current.selected = selected;
  // Só redesenha quando algo muda (economiza bateria no celular).
  useEffect(() => state.current.kick(), [selected]);

  // (Re)cria a simulação preservando posições já calculadas.
  useEffect(() => {
    const prev = new Map(state.current.nodes.map((n) => [n.id, n]));
    state.current.nodes = graph.nodes.map((n, i) => {
      const p = prev.get(n.id);
      const a = i * 2.39996;
      const r = n.type === 'root' ? 0 : 60 + Math.sqrt(i) * 28;
      return { ...n, x: p?.x ?? Math.cos(a) * r, y: p?.y ?? Math.sin(a) * r, vx: 0, vy: 0 };
    });
    state.current.alpha = prev.size ? 0.5 : 1;
    state.current.kick();
  }, [graph]);

  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext('2d')!;
    const sim = state.current;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let width = 0;
    let height = 0;
    const resize = () => {
      state.current.kick();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      canvas.width = width * dpr;
      canvas.height = height * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);

    const step = () => {
      const s = state.current;
      const ns = s.nodes;
      const byId = new Map(ns.map((n) => [n.id, n]));
      if (s.alpha > 0.01) {
        const iters = reduce ? 40 : 1;
        for (let it = 0; it < iters && s.alpha > 0.01; it++) {
          for (let i = 0; i < ns.length; i++) {
            const a = ns[i];
            for (let j = i + 1; j < ns.length; j++) {
              const b = ns[j];
              let dx = a.x - b.x;
              let dy = a.y - b.y;
              let d2 = dx * dx + dy * dy;
              if (d2 < 1) { dx = Math.random(); dy = Math.random(); d2 = 1; }
              if (d2 > 90000) continue;
              const f = (900 * s.alpha) / d2;
              a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
            }
          }
          for (const e of graph.edges) {
            const a = byId.get(e.source);
            const b = byId.get(e.target);
            if (!a || !b) continue;
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const d = Math.sqrt(dx * dx + dy * dy) || 1;
            const rest = e.status === 'suggested' ? 120 : 70 + (a.type === 'root' || b.type === 'root' ? 40 : 0);
            const f = ((d - rest) / d) * 0.06 * s.alpha;
            a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
          }
          for (const n of ns) {
            if (n.type === 'root') { n.x = 0; n.y = 0; n.vx = 0; n.vy = 0; continue; }
            n.vx -= n.x * 0.002 * s.alpha; n.vy -= n.y * 0.002 * s.alpha;
            n.x += n.vx; n.y += n.vy; n.vx *= 0.6; n.vy *= 0.6;
          }
          s.alpha *= 0.985;
        }
      }
      // Desenho
      const { x: ox, y: oy, k } = s.view;
      ctx.clearRect(0, 0, width, height);
      ctx.save();
      ctx.translate(width / 2 + ox, height / 2 + oy);
      ctx.scale(k, k);
      const focus = s.selected;
      const nearSet = new Set<string>();
      if (focus) for (const e of graph.edges) { if (e.source === focus) nearSet.add(e.target); if (e.target === focus) nearSet.add(e.source); }
      for (const e of graph.edges) {
        const a = byId.get(e.source);
        const b = byId.get(e.target);
        if (!a || !b) continue;
        const lit = focus && (e.source === focus || e.target === focus);
        ctx.globalAlpha = focus ? (lit ? 0.95 : 0.08) : e.status === 'suggested' ? 0.35 : 0.28;
        ctx.strokeStyle = lit ? COLORS[a.id === focus ? b.type : a.type] : e.status === 'suggested' ? '#FBBF24' : '#00D9FF';
        ctx.lineWidth = (lit ? 1.6 : 1) / k;
        ctx.setLineDash(e.status === 'suggested' ? [4 / k, 4 / k] : []);
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      }
      ctx.setLineDash([]);
      for (const n of ns) {
        const r = 3 + n.weight * 1.6;
        const dim = focus && n.id !== focus && !nearSet.has(n.id);
        ctx.globalAlpha = dim ? 0.18 : 1;
        ctx.fillStyle = COLORS[n.type];
        ctx.shadowColor = COLORS[n.type];
        ctx.shadowBlur = n.id === focus ? 18 : n.weight >= 3 ? 10 : 0;
        ctx.beginPath(); ctx.arc(n.x, n.y, n.id === focus ? r + 2 : r, 0, Math.PI * 2); ctx.fill();
        ctx.shadowBlur = 0;
        const showLabel = n.weight >= 3 || n.id === focus || nearSet.has(n.id) || n.id === s.hover || k > 1.6;
        if (showLabel && !dim) {
          ctx.globalAlpha = 0.9;
          ctx.fillStyle = '#E6F1FF';
          ctx.font = `${(n.weight >= 3 ? 12 : 10.5) / k}px Inter, system-ui, sans-serif`;
          ctx.textAlign = 'center';
          ctx.fillText(n.label.length > 26 ? n.label.slice(0, 25) + '…' : n.label, n.x, n.y + r + 12 / k);
        }
      }
      ctx.restore();
      ctx.globalAlpha = 1;
      if (s.alpha > 0.01) s.raf = requestAnimationFrame(step);
      else s.running = false;
    };
    state.current.kick = () => {
      if (state.current.running) return;
      state.current.running = true;
      state.current.raf = requestAnimationFrame(step);
    };
    state.current.running = false;
    state.current.kick();

    // Interação: arrastar, pinça, roda e toque para selecionar.
    const pointers = new Map<number, { x: number; y: number }>();
    let moved = false;
    let pinch = 0;
    const toWorld = (cx: number, cy: number) => {
      const rect = canvas.getBoundingClientRect();
      const { x, y, k } = state.current.view;
      return { x: (cx - rect.left - width / 2 - x) / k, y: (cy - rect.top - height / 2 - y) / k };
    };
    const hit = (cx: number, cy: number) => {
      const p = toWorld(cx, cy);
      let best: SimNode | null = null;
      let bd = 22 / state.current.view.k;
      for (const n of state.current.nodes) { const d = Math.hypot(n.x - p.x, n.y - p.y); if (d < bd) { bd = d; best = n; } }
      return best;
    };
    const zoom = (factor: number, cx: number, cy: number) => {
      const v = state.current.view;
      const rect = canvas.getBoundingClientRect();
      const nk = Math.max(0.25, Math.min(4, v.k * factor));
      const px = cx - rect.left - width / 2;
      const py = cy - rect.top - height / 2;
      v.x = px - ((px - v.x) * nk) / v.k;
      v.y = py - ((py - v.y) * nk) / v.k;
      v.k = nk;
      state.current.kick();
    };
    const down = (e: PointerEvent) => { canvas.setPointerCapture(e.pointerId); pointers.set(e.pointerId, { x: e.clientX, y: e.clientY }); moved = false; if (pointers.size === 2) { const [a, b] = [...pointers.values()]; pinch = Math.hypot(a.x - b.x, a.y - b.y); } };
    const move = (e: PointerEvent) => {
      const p = pointers.get(e.pointerId);
      if (!p) { const h = hit(e.clientX, e.clientY); if ((h?.id ?? null) !== state.current.hover) { state.current.hover = h?.id ?? null; state.current.kick(); } canvas.style.cursor = h ? 'pointer' : 'grab'; return; }
      if (pointers.size === 2) {
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        const [a, b] = [...pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (pinch) zoom(d / pinch, (a.x + b.x) / 2, (a.y + b.y) / 2);
        pinch = d;
        moved = true;
        return;
      }
      const dx = e.clientX - p.x;
      const dy = e.clientY - p.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
      state.current.view.x += dx; state.current.view.y += dy;
      state.current.kick();
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    };
    const up = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      if (!moved && pointers.size === 0) onSelect(hit(e.clientX, e.clientY)?.id ?? null);
    };
    const wheel = (e: WheelEvent) => { e.preventDefault(); zoom(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX, e.clientY); };
    canvas.addEventListener('pointerdown', down);
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', up);
    canvas.addEventListener('wheel', wheel, { passive: false });
    return () => {
      cancelAnimationFrame(sim.raf);
      sim.running = false;
      ro.disconnect();
      canvas.removeEventListener('pointerdown', down);
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerup', up);
      canvas.removeEventListener('pointercancel', up);
      canvas.removeEventListener('wheel', wheel);
    };
  }, [graph, onSelect]);

  return (
    <div className="relative">
      <canvas ref={ref} className="block h-[60vh] min-h-[360px] w-full touch-none bg-[radial-gradient(ellipse_at_center,rgb(0_217_255/0.06),transparent_70%)]" role="img" aria-label={`Mapa neural com ${graph.nodes.length} registros e ${graph.edges.length} conexões. Use a lista ao lado para navegar pelo teclado.`} />
      <button onClick={() => { state.current.view = { x: 0, y: 0, k: 1 }; state.current.kick(); onSelect(null); }} className="absolute right-2 top-2 grid h-9 w-9 place-items-center rounded-lg border border-line bg-void/70 text-muted hover:text-ink cursor-pointer" aria-label="Centralizar mapa"><Maximize2 className="h-4 w-4" /></button>
      <ul className="sr-only">{graph.nodes.map((n) => <li key={n.id}><button onClick={() => onSelect(n.id)}>{LABEL[n.type]}: {n.label}</button></li>)}</ul>
    </div>
  );
}
