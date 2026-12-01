import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Building2, Plus, ArrowLeft, Trash2, FolderKanban, Scale, NotebookPen, Brain, Target, Wallet, ClipboardList, AlertTriangle, Search } from 'lucide-react';
import type { Company } from '@/core/types.ts';
import { useApp, useDerived, useRows } from '@/lib/app.tsx';
import { useJarvis } from '@/lib/jarvis.tsx';
import { analyzeBudget, brl } from '@/core/life/finance.ts';
import { goalProgress } from '@/core/life/lifeScore.ts';
import { KIND_LABEL } from '@/core/brain/classify.ts';
import { redactSecrets } from '@/core/brain/secrets.ts';
import { Badge, Button, Card, CardHeader, EmptyState, Field, Input, PageHeader, Select, Spinner, Textarea } from '@/components/ui/index.tsx';
import { ProgressBar } from '@/components/life.tsx';

const STATUS: Record<Company['status'], string> = { idea: 'Ideia', active: 'Ativa', paused: 'Pausada', closed: 'Encerrada' };

export default function Companies() {
  const { id } = useParams();
  return id ? <CompanyDetail id={id} /> : <CompanyList />;
}

function CompanyList() {
  const app = useApp();
  const { toast } = useJarvis();
  const navigate = useNavigate();
  const companies = useRows('companies', { order: [{ field: 'name', asc: true }] });
  const [name, setName] = useState('');
  const create = async () => {
    const n = name.trim();
    if (!n) return;
    if ((companies.data ?? []).some((c) => c.name.trim().toLowerCase() === n.toLowerCase())) return toast({ title: 'Empresa já cadastrada', body: n, tone: 'error' });
    const c = await app.repo.table('companies').insert({ name: n, status: 'active' });
    setName('');
    navigate(`/cerebro/empresas/${c.id}`);
  };
  return (
    <div className="space-y-5">
      <PageHeader title="Empresas" subtitle="Cada empresa é uma base de conhecimento independente: projetos, decisões, documentos, memórias e finanças." />
      <Card className="flex flex-col gap-2 p-4 sm:flex-row">
        <Input value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && create()} placeholder="Nome da empresa (ex.: Connectfly, FlyDelivery, TG Baterias)" aria-label="Nome da nova empresa" />
        <Button onClick={create} disabled={!name.trim()}><Plus className="h-4 w-4" /> Cadastrar empresa</Button>
      </Card>
      {companies.isLoading ? <Spinner /> : companies.data?.length ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {companies.data.map((c) => (
            <Link key={c.id} to={`/cerebro/empresas/${c.id}`} className="glass glow-border rounded-2xl p-4 transition hover:-translate-y-0.5">
              <div className="flex items-center gap-3">
                <span className="grid h-10 w-10 place-items-center rounded-xl bg-violet/15 font-display text-lg text-violet">{c.name.charAt(0).toUpperCase()}</span>
                <div className="min-w-0">
                  <p className="truncate font-medium">{c.name}</p>
                  <p className="truncate text-xs text-muted">{c.segment || 'Segmento não informado'}</p>
                </div>
                <Badge className="ml-auto" tone={c.status === 'active' ? 'success' : 'default'}>{STATUS[c.status]}</Badge>
              </div>
              {c.description && <p className="mt-3 line-clamp-2 text-sm text-muted">{c.description}</p>}
            </Link>
          ))}
        </div>
      ) : <Card><EmptyState icon={<Building2 className="h-5 w-5" />} title="Nenhuma empresa cadastrada" text="Cadastre suas empresas para o JARVIS relacionar projetos, decisões, documentos e memórias a cada uma." /></Card>}
    </div>
  );
}

function CompanyDetail({ id }: { id: string }) {
  const app = useApp();
  const navigate = useNavigate();
  const data = useDerived(['company', id, app.version], async (repo) => {
    const now = new Date();
    const [company, projects, notes, decisions, memories, goals, budget, tasks] = await Promise.all([
      repo.table('companies').get(id),
      repo.table('projects').list({ eq: { company_id: id }, isNull: ['deleted_at'] }),
      repo.table('notes').list({ eq: { company_id: id }, isNull: ['deleted_at'], order: [{ field: 'updated_at', asc: false }] }),
      repo.table('decisions').list({ eq: { company_id: id }, order: [{ field: 'decided_on', asc: false }] }),
      repo.table('user_memories').list({ eq: { company_id: id, active: true } }),
      repo.table('goals').list({ eq: { company_id: id } }),
      repo.table('budget_lines').list({ eq: { company_id: id, active: true } }),
      repo.table('tasks').list({ isNull: ['deleted_at'], in: { status: ['todo', 'in_progress'] } }),
    ]);
    const pids = new Set(projects.map((p) => p.id));
    const open = tasks.filter((t) => t.project_id && pids.has(t.project_id));
    const overdue = open.filter((t) => t.due_at && new Date(t.due_at) < now);
    return { company, projects, notes, decisions, memories: memories.filter((m) => !m.superseded_at), goals, budget, open, overdue, now };
  });
  if (data.isLoading) return <Spinner />;
  const d = data.data;
  if (!d?.company) return <Card><EmptyState icon={<Building2 className="h-5 w-5" />} title="Empresa não encontrada" text="Ela pode ter sido excluída." action={<Button variant="soft" onClick={() => navigate('/cerebro/empresas')}>Voltar</Button>} /></Card>;
  const c = d.company;
  const today = d.now.toISOString().slice(0, 10);
  const last30 = new Date(d.now.getTime() - 30 * 86400000).toISOString().slice(0, 10);
  const recentDecisions = d.decisions.filter((x) => x.decided_on >= last30);
  const lateProjects = d.projects.filter((p) => p.due_date && p.due_date < today && (p.status === 'active' || p.status === 'planning'));
  const fin = d.budget.length ? analyzeBudget(d.budget) : null;

  // Resumo da situação — somente fatos registrados, com a origem de cada um.
  const facts = [
    `${d.projects.filter((p) => p.status === 'active').length} projeto(s) ativo(s)${lateProjects.length ? `, ${lateProjects.length} com prazo vencido` : ''} (Projetos).`,
    `${d.open.length} tarefa(s) em aberto nos projetos da empresa${d.overdue.length ? `, ${d.overdue.length} atrasada(s)` : ''} (Tarefas).`,
    `${recentDecisions.length} decisão(ões) registrada(s) nos últimos 30 dias (Diário de decisões).`,
    `${d.notes.length} registro(s) no Meu Cérebro e ${d.memories.length} memória(s) ativa(s).`,
    fin && fin.income > 0 ? `Orçamento da empresa: receita ${brl(fin.income)}/mês, saldo projetado ${brl(fin.balance)}/mês (Orçamento).` : 'Sem orçamento cadastrado para a empresa — não é possível avaliar a situação financeira.',
  ];
  const risks = [
    ...lateProjects.map((p) => `Projeto “${p.name}” passou do prazo.`),
    ...(d.overdue.length ? [`${d.overdue.length} tarefa(s) atrasada(s).`] : []),
    ...(fin && fin.balance < 0 ? [`Déficit projetado de ${brl(-fin.balance)}/mês.`] : []),
  ];

  return (
    <div className="space-y-5">
      <Button variant="ghost" size="sm" onClick={() => navigate('/cerebro/empresas')}><ArrowLeft className="h-4 w-4" /> Empresas</Button>
      <PageHeader title={c.name} subtitle={c.segment || 'Base de conhecimento da empresa'} actions={<Button variant="outline" onClick={() => navigate(`/cerebro?empresa=${c.id}`)}><Search className="h-4 w-4" /> Pesquisar nesta empresa</Button>} />

      <Card>
        <CardHeader title="Situação atual" icon={<ClipboardList className="h-4 w-4" />} subtitle="Baseada apenas nos dados registrados — cada linha indica a fonte" />
        <div className="grid gap-4 px-5 pb-5 md:grid-cols-2">
          <ul className="space-y-1.5 text-sm">{facts.map((f) => <li key={f}>• {f}</li>)}</ul>
          <div>
            <p className="label-tech mb-2 flex items-center gap-1.5"><AlertTriangle className="h-3.5 w-3.5 text-warn" /> Pontos de atenção</p>
            {risks.length ? <ul className="space-y-1 text-sm">{risks.map((r) => <li key={r}>• {r}</li>)}</ul> : <p className="text-sm text-muted">Nenhum risco identificado nos dados disponíveis. Isso não significa ausência de riscos fora do JARVIS.</p>}
          </div>
        </div>
      </Card>

      <CompanyProfile company={c} />

      <div className="grid gap-5 lg:grid-cols-2">
        <Section title="Projetos" icon={<FolderKanban className="h-4 w-4" />} empty="Vincule projetos a esta empresa na tela de Projetos." items={d.projects.map((p) => ({ id: p.id, title: p.name, meta: p.due_date ? `prazo ${p.due_date.split('-').reverse().join('/')}` : p.status, link: `/projetos?id=${p.id}` }))} />
        <Section title="Decisões" icon={<Scale className="h-4 w-4" />} empty="Nenhuma decisão registrada." action={<Link to={`/cerebro/decisoes?empresa=${c.id}`} className="text-xs text-cyan">+ registrar</Link>} items={d.decisions.map((x) => ({ id: x.id, title: x.title, meta: x.decided_on.split('-').reverse().join('/'), link: `/cerebro/decisoes?id=${x.id}` }))} />
        <Section title="Documentos e anotações" icon={<NotebookPen className="h-4 w-4" />} empty="Nenhum registro ligado a esta empresa." action={<Link to={`/notas?empresa=${c.id}`} className="text-xs text-cyan">ver todos</Link>} items={d.notes.slice(0, 12).map((n) => ({ id: n.id, title: n.title || 'Sem título', meta: KIND_LABEL[n.kind ?? 'note'], sub: redactSecrets(n.content_text).slice(0, 90), link: `/notas?id=${n.id}` }))} />
        <Section title="Memórias" icon={<Brain className="h-4 w-4" />} empty="Diga: “Jarvis, lembre-se de que a comissão dos afiliados da empresa é de 25%”." items={d.memories.map((m) => ({ id: m.id, title: m.content, meta: m.category, link: '/cerebro/memorias' }))} />
        <Card>
          <CardHeader title="Metas e indicadores" icon={<Target className="h-4 w-4" />} />
          <ul className="space-y-3 px-5 pb-5">
            {d.goals.length ? d.goals.map((g) => (
              <li key={g.id} className="text-sm"><div className="mb-1 flex justify-between"><span>{g.title}</span><span className="text-muted">{g.current}{g.target != null ? ` / ${g.target}` : ''} {g.unit ?? ''}</span></div><ProgressBar value={goalProgress(g)} /></li>
            )) : <li className="text-sm text-muted">Crie metas em Minha Vida e vincule a esta empresa (em breve direto por aqui).</li>}
          </ul>
        </Card>
        <Card>
          <CardHeader title="Finanças da empresa" icon={<Wallet className="h-4 w-4" />} />
          <div className="px-5 pb-5 text-sm">
            {fin ? <ul className="space-y-1">{fin.findings.map((f) => <li key={f}>• {f}</li>)}</ul> : <p className="text-muted">Nenhum lançamento vinculado. O orçamento empresarial separado do pessoal chega na próxima fase do módulo financeiro.</p>}
          </div>
        </Card>
      </div>
    </div>
  );
}

function CompanyProfile({ company: c }: { company: Company }) {
  const app = useApp();
  const navigate = useNavigate();
  const t = app.repo.table('companies');
  const save = (patch: Partial<Company>) => t.update(c.id, patch);
  const fields: { key: keyof Company; label: string; placeholder: string }[] = [
    { key: 'description', label: 'História e descrição', placeholder: 'O que a empresa faz, como começou…' },
    { key: 'business_model', label: 'Modelo de negócio', placeholder: 'Como gera receita, ticket médio, canais…' },
    { key: 'objectives', label: 'Objetivos', placeholder: 'Metas de curto e longo prazo' },
    { key: 'products', label: 'Produtos e serviços', placeholder: 'Principais ofertas' },
    { key: 'customers', label: 'Clientes, fornecedores e parceiros', placeholder: 'Perfil de clientes, principais parceiros…' },
    { key: 'systems', label: 'Sistemas utilizados', placeholder: 'Supabase, n8n, ERP, CRM…' },
  ];
  return (
    <Card>
      <details>
        <summary className="cursor-pointer px-5 py-4 label-tech">Ficha da empresa (editar)</summary>
        <div className="grid gap-3 px-5 pb-5 md:grid-cols-2">
          <Field label="Nome"><Input defaultValue={c.name} onBlur={(e) => e.target.value.trim() && e.target.value.trim() !== c.name && save({ name: e.target.value.trim() })} /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Segmento"><Input defaultValue={c.segment ?? ''} onBlur={(e) => save({ segment: e.target.value.trim() || null })} /></Field>
            <Field label="Situação"><Select defaultValue={c.status} onChange={(e) => save({ status: e.target.value as Company['status'] })}>{Object.entries(STATUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
          </div>
          {fields.map((f) => (
            <Field key={f.key} label={f.label}><Textarea rows={3} defaultValue={(c[f.key] as string) ?? ''} placeholder={f.placeholder} onBlur={(e) => e.target.value !== ((c[f.key] as string) ?? '') && save({ [f.key]: e.target.value.trim() || null })} /></Field>
          ))}
          <div className="md:col-span-2">
            <Button variant="danger" size="sm" onClick={async () => { if (window.confirm(`Excluir a empresa “${c.name}”? Projetos, notas, decisões e memórias NÃO serão apagados — apenas perdem o vínculo.`)) { await t.remove(c.id); navigate('/cerebro/empresas'); } }}><Trash2 className="h-4 w-4" /> Excluir empresa</Button>
          </div>
        </div>
      </details>
    </Card>
  );
}

function Section({ title, icon, items, empty, action }: { title: string; icon: React.ReactNode; items: { id: string; title: string; meta?: string; sub?: string; link: string }[]; empty: string; action?: React.ReactNode }) {
  return (
    <Card>
      <CardHeader title={`${title} (${items.length})`} icon={icon} action={action} />
      <ul className="px-3 pb-4">
        {items.length ? items.map((i) => (
          <li key={i.id}><Link to={i.link} className="flex items-start gap-2 rounded-lg px-2 py-2 hover:bg-white/[0.03]"><span className="min-w-0 flex-1"><span className="block truncate text-sm">{i.title}</span>{i.sub && <span className="block truncate text-xs text-muted">{i.sub}</span>}</span>{i.meta && <span className="shrink-0 text-[11px] text-muted">{i.meta}</span>}</Link></li>
        )) : <li className="px-2 text-sm text-muted">{empty}</li>}
      </ul>
    </Card>
  );
}
