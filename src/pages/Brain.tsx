import { useDeferredValue, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Search, Brain as BrainIcon, Building2, Scale, Network, Lock, Lightbulb, BookOpen, NotebookPen, Link2, Users, FileText, MessagesSquare,
  Target, Wallet, Contact, Inbox, Sparkles, ArrowRight, CheckSquare, CalendarDays, FolderKanban, Plus,
} from 'lucide-react';
import type { BrainKind } from '@/core/types.ts';
import { useApp, useDerived } from '@/lib/app.tsx';
import { answerFromHits, buildIndex, HIT_LABEL, loadBrainData, parseQuery, searchIndex, toDocs, type HitType } from '@/core/brain/search.ts';
import { classifyCapture, KIND_LABEL } from '@/core/brain/classify.ts';
import { Badge, Button, Card, CardHeader, EmptyState, Input, PageHeader, Select, Spinner } from '@/components/ui/index.tsx';
import { cn } from '@/lib/cn.ts';

const AREAS: { kind: BrainKind; icon: typeof NotebookPen }[] = [
  { kind: 'note', icon: NotebookPen }, { kind: 'idea', icon: Lightbulb }, { kind: 'strategy', icon: Target }, { kind: 'decision', icon: Scale },
  { kind: 'study', icon: BookOpen }, { kind: 'document', icon: FileText }, { kind: 'meeting', icon: Users }, { kind: 'conversation', icon: MessagesSquare },
  { kind: 'link', icon: Link2 }, { kind: 'finance', icon: Wallet }, { kind: 'contact', icon: Contact },
];
const TYPE_ICON: Record<HitType, typeof NotebookPen> = { note: NotebookPen, task: CheckSquare, event: CalendarDays, project: FolderKanban, memory: BrainIcon, decision: Scale, company: Building2, goal: Target };

export default function Brain() {
  const app = useApp();
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [type, setType] = useState<HitType | ''>('');
  const [params] = useSearchParams();
  const [company, setCompany] = useState(params.get('empresa') ?? '');
  const [period, setPeriod] = useState<'' | '7' | '30' | '90' | '365'>('');
  const dq = useDeferredValue(q);
  const data = useDerived(['brain-data', app.version], (repo) => loadBrainData(repo));
  const index = useMemo(() => (data.data ? buildIndex(toDocs(data.data), data.data.companies) : null), [data.data]);

  const result = useMemo(() => {
    if (!index || !data.data || (dq.trim().length < 2 && !company && !type)) return null;
    const parsed = parseQuery(dq, new Date(), data.data.companies);
    const extra = {
      ...(type ? { types: [type] } : {}),
      ...(company ? { companyId: company } : {}),
      ...(period ? { from: new Date(Date.now() - Number(period) * 86400000).toISOString() } : {}),
    };
    const hits = searchIndex(index, parsed, extra, 40);
    return { parsed, hits, answer: answerFromHits(dq || 'filtros selecionados', hits, parsed) };
  }, [index, data.data, dq, type, company, period]);

  const d = data.data;
  const count = (k: BrainKind) => d?.notes.filter((n) => (n.kind ?? 'note') === k).length ?? 0;
  const captures = d?.notes.filter((n) => n.kind === 'capture') ?? [];

  return (
    <div className="space-y-5">
      <PageHeader title="Meu Cérebro" subtitle="Sua central de conhecimento: tudo o que importa, organizado e encontrável." actions={<Button onClick={() => navigate('/notas?novo=1')}><Plus className="h-4 w-4" /> Novo registro</Button>} />

      {/* Busca universal */}
      <Card className="p-4 md:p-5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-cyan" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Pergunte: “contrato que assinei no mês passado”, “decisões da FlyDelivery”…" className="h-12 pl-12 text-base" aria-label="Busca universal no Meu Cérebro" />
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Select value={type} onChange={(e) => setType(e.target.value as HitType | '')} className="h-9 w-auto text-xs" aria-label="Filtrar por tipo">
            <option value="">Todos os tipos</option>
            {(Object.keys(HIT_LABEL) as HitType[]).map((t) => <option key={t} value={t}>{HIT_LABEL[t]}</option>)}
          </Select>
          <Select value={company} onChange={(e) => setCompany(e.target.value)} className="h-9 w-auto text-xs" aria-label="Filtrar por empresa">
            <option value="">Todas as empresas</option>
            {d?.companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
          <Select value={period} onChange={(e) => setPeriod(e.target.value as typeof period)} className="h-9 w-auto text-xs" aria-label="Filtrar por período">
            <option value="">Qualquer data</option><option value="7">Últimos 7 dias</option><option value="30">Últimos 30 dias</option><option value="90">Últimos 3 meses</option><option value="365">Último ano</option>
          </Select>
        </div>
        {data.isLoading && <div className="mt-4"><Spinner /></div>}
        {result && (
          <div className="mt-4">
            <p className="mb-3 flex items-start gap-2 rounded-xl border border-cyan/25 bg-cyan/5 px-3 py-2 text-sm" role="status"><Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-cyan" /> {result.answer}</p>
            {result.hits.length > 0 ? (
              <ul className="divide-y divide-line">
                {result.hits.map((h) => {
                  const Icon = TYPE_ICON[h.type];
                  return (
                    <li key={h.type + h.id}>
                      <Link to={h.link} className="flex items-start gap-3 rounded-lg px-2 py-3 hover:bg-white/[0.03]">
                        <Icon className="mt-0.5 h-4 w-4 shrink-0 text-cyan" />
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-medium">{h.title}</p>
                          {h.snippet && h.snippet !== h.title && <p className="mt-0.5 line-clamp-2 text-xs text-muted">{h.snippet}</p>}
                          <div className="mt-1 flex flex-wrap gap-1.5">
                            <Badge>{h.type === 'note' && h.kind && h.kind !== 'note' ? KIND_LABEL[h.kind] : HIT_LABEL[h.type]}</Badge>
                            {h.companyName && <Badge tone="violet">{h.companyName}</Badge>}
                            {h.date && <span className="text-[11px] text-muted">{new Date(h.date).toLocaleDateString('pt-BR')}</span>}
                          </div>
                        </div>
                        <ArrowRight className="mt-1 h-4 w-4 shrink-0 text-muted" aria-label="Abrir fonte original" />
                      </Link>
                    </li>
                  );
                })}
              </ul>
            ) : <EmptyState icon={<Search className="h-5 w-5" />} title="Nada encontrado" text="Tente outras palavras, remova filtros ou amplie o período." />}
          </div>
        )}
      </Card>

      {/* Módulos */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
        <Tile to="/cerebro/empresas" icon={Building2} label="Empresas" value={d?.companies.length} tone="violet" />
        <Tile to="/cerebro/mapa" icon={Network} label="Mapa Neural" value={d ? d.notes.length + d.companies.length + d.projects.length + d.decisions.length : undefined} hint="conexões" />
        <Tile to="/cerebro/decisoes" icon={Scale} label="Decisões" value={d?.decisions.length} />
        <Tile to="/cerebro/memorias" icon={BrainIcon} label="Memórias" value={d?.memories.filter((m) => !m.superseded_at).length} />
        <Tile to="/cerebro/cofre" icon={Lock} label="Cofre" hint="cifrado" tone="danger" />
        <Tile to="/notas?tipo=capture" icon={Inbox} label="Capturas" value={captures.length} tone={captures.length ? 'warn' : undefined} />
      </div>

      <Card>
        <CardHeader title="Áreas do conhecimento" icon={<BookOpen className="h-4 w-4" />} subtitle="Toque para abrir. O tipo de cada registro pode ser alterado no editor." />
        <div className="grid grid-cols-2 gap-2 px-5 pb-5 sm:grid-cols-3 lg:grid-cols-4">
          {AREAS.map(({ kind, icon: Icon }) => (
            <Link key={kind} to={`/notas?tipo=${kind}`} className="glow-border flex items-center gap-3 rounded-xl border border-line px-3 py-3 transition hover:-translate-y-0.5">
              <Icon className="h-4.5 w-4.5 text-cyan" />
              <span className="flex-1 text-sm">{KIND_LABEL[kind]}</span>
              <span className="font-mono text-xs text-muted">{count(kind)}</span>
            </Link>
          ))}
        </div>
      </Card>

      {captures.length > 0 && <CaptureInbox />}
    </div>
  );
}

function Tile({ to, icon: Icon, label, value, hint, tone }: { to: string; icon: typeof NotebookPen; label: string; value?: number; hint?: string; tone?: 'violet' | 'danger' | 'warn' }) {
  return (
    <Link to={to} className="glass glow-border rounded-2xl p-4 transition hover:-translate-y-0.5">
      <Icon className={cn('h-5 w-5', tone === 'violet' ? 'text-violet' : tone === 'danger' ? 'text-danger' : tone === 'warn' ? 'text-warn' : 'text-cyan')} />
      <p className="mt-3 text-sm font-medium">{label}</p>
      <p className="text-xs text-muted">{value != null ? value : ''} {hint ?? ''}</p>
    </Link>
  );
}

/** Capturas: entram sem interromper e o JARVIS sugere como organizar — o usuário aprova. */
function CaptureInbox() {
  const app = useApp();
  const data = useDerived(['brain-data', app.version], (repo) => loadBrainData(repo));
  const d = data.data;
  if (!d) return null;
  const caps = d.notes.filter((n) => n.kind === 'capture').slice(0, 10);
  return (
    <Card>
      <CardHeader title="Capturas para organizar" icon={<Inbox className="h-4 w-4" />} subtitle="Sugestões automáticas — aplique com um toque" />
      <ul className="space-y-2 px-5 pb-5">
        {caps.map((n) => {
          const s = classifyCapture(`${n.title}\n${n.content_text}`, d.companies, d.projects);
          const comp = d.companies.find((c) => c.id === s.companyId);
          const proj = d.projects.find((p) => p.id === s.projectId);
          return (
            <li key={n.id} className="rounded-xl border border-line p-3">
              <p className="text-sm font-medium">{n.title || s.title}</p>
              <p className="mt-0.5 text-xs text-muted">Sugestão: <strong className="text-ink">{KIND_LABEL[s.kind]}</strong> ({s.kindReason}){comp && <> · empresa <strong className="text-ink">{comp.name}</strong></>}{proj && <> · projeto <strong className="text-ink">{proj.name}</strong></>}{s.tags.length > 0 && <> · #{s.tags.join(' #')}</>}</p>
              <div className="mt-2 flex gap-2">
                <Button size="sm" variant="soft" onClick={() => app.repo.table('notes').update(n.id, { kind: s.kind === 'note' ? 'note' : s.kind, company_id: s.companyId, project_id: s.projectId ?? n.project_id, title: n.title || s.title, tags: [...new Set([...n.tags, ...s.tags])], url: n.url ?? s.url, has_secret: s.hasSecret })}>Aplicar sugestão</Button>
                <Link to={`/notas?id=${n.id}`} className="inline-flex h-8 items-center px-3 text-sm text-muted hover:text-ink">Abrir</Link>
              </div>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
