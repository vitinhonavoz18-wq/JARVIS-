import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Scale, Plus, Star, Trash2, CalendarClock } from 'lucide-react';
import type { Decision } from '@/core/types.ts';
import { useApp, useRows } from '@/lib/app.tsx';
import { localDateKey, localDateOf } from '@/core/time.ts';
import { Badge, Button, Card, Dialog, EmptyState, Field, Input, PageHeader, Select, Spinner, Textarea } from '@/components/ui/index.tsx';
import { cn } from '@/lib/cn.ts';

const STATUS: Record<Decision['status'], string> = { open: 'Em análise', decided: 'Decidida', reviewed: 'Revisada', reverted: 'Revertida' };

export default function Decisions() {
  const app = useApp();
  const [params, setParams] = useSearchParams();
  const decisions = useRows('decisions', { order: [{ field: 'decided_on', asc: false }] });
  const companies = useRows('companies', { order: [{ field: 'name', asc: true }] });
  const projects = useRows('projects', { isNull: ['deleted_at'] });
  const [editing, setEditing] = useState<Decision | 'new' | null>(params.get('empresa') || params.get('novo') ? 'new' : null);
  const [focus, setFocus] = useState<string | null>(params.get('id'));
  const today = localDateKey(localDateOf(new Date(), app.prefs.timezone));
  const cname = (id: string | null) => companies.data?.find((c) => c.id === id)?.name;
  const pname = (id: string | null) => projects.data?.find((p) => p.id === id)?.name;

  useEffect(() => {
    if (focus) document.getElementById(`dec-${focus}`)?.scrollIntoView({ block: 'center' });
  }, [focus, decisions.data]);

  const rows = decisions.data ?? [];
  const reviewed = rows.filter((d) => d.outcome_rating != null);
  const avg = reviewed.length ? reviewed.reduce((s, d) => s + d.outcome_rating!, 0) / reviewed.length : null;

  return (
    <div className="space-y-5">
      <PageHeader title="Diário de Decisões" subtitle="Registre o que decidiu, por quê e o que esperava. Depois, compare com o resultado real para aprender com o padrão." actions={<Button onClick={() => setEditing('new')}><Plus className="h-4 w-4" /> Registrar decisão</Button>} />
      {rows.length > 0 && (
        <div className="grid grid-cols-3 gap-3">
          <Card className="p-4"><p className="text-xs text-muted">Decisões</p><p className="font-display text-2xl">{rows.length}</p></Card>
          <Card className="p-4"><p className="text-xs text-muted">Aguardando revisão</p><p className="font-display text-2xl">{rows.filter((d) => d.review_on && d.review_on <= today && d.status === 'decided').length}</p></Card>
          <Card className="p-4"><p className="text-xs text-muted">Avaliação média dos resultados</p><p className="font-display text-2xl">{avg == null ? '—' : `${avg.toFixed(1)}/5`}</p><p className="text-[10px] text-muted">{reviewed.length} revisada(s)</p></Card>
        </div>
      )}
      {decisions.isLoading ? <Spinner /> : rows.length ? (
        <ul className="space-y-3">
          {rows.map((d) => (
            <li key={d.id} id={`dec-${d.id}`}>
              <Card className={cn('p-4', focus === d.id && 'border-cyan/50')}>
                <div className="flex flex-wrap items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">{d.title}</p>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted">
                      <span>{d.decided_on.split('-').reverse().join('/')}</span>
                      <Badge tone={d.status === 'reviewed' ? 'success' : d.status === 'reverted' ? 'danger' : 'cyan'}>{STATUS[d.status]}</Badge>
                      {cname(d.company_id) && <Badge tone="violet">{cname(d.company_id)}</Badge>}
                      {pname(d.project_id) && <Badge>{pname(d.project_id)}</Badge>}
                      {d.review_on && d.status === 'decided' && <span className={cn('inline-flex items-center gap-1', d.review_on <= today && 'text-warn')}><CalendarClock className="h-3 w-3" /> revisar em {d.review_on.split('-').reverse().join('/')}</span>}
                    </div>
                  </div>
                  <Button variant="ghost" size="sm" onClick={() => { setFocus(d.id); setEditing(d); }}>{d.status === 'decided' && d.review_on && d.review_on <= today ? 'Revisar resultado' : 'Abrir'}</Button>
                </div>
                {d.choice && <p className="mt-2 text-sm"><span className="text-muted">Escolha:</span> {d.choice}</p>}
                {d.rationale && <p className="mt-1 text-sm"><span className="text-muted">Por quê:</span> {d.rationale}</p>}
                {d.outcome && <p className="mt-1 text-sm"><span className="text-muted">Resultado:</span> {d.outcome} {d.outcome_rating != null && <span className="text-warn">{'★'.repeat(d.outcome_rating)}</span>}</p>}
              </Card>
            </li>
          ))}
        </ul>
      ) : <Card><EmptyState icon={<Scale className="h-5 w-5" />} title="Nenhuma decisão registrada" text="Ex.: “Comissão dos afiliados do FlyDelivery: 25% recorrente”. Registre o contexto e uma data para revisar o resultado." /></Card>}

      <DecisionDialog
        value={editing}
        defaultCompany={params.get('empresa')}
        onClose={() => { setEditing(null); if (params.get('empresa') || params.get('id') || params.get('novo')) { params.delete('empresa'); params.delete('id'); params.delete('novo'); setParams(params, { replace: true }); } }}
        today={today}
      />
    </div>
  );
}

function DecisionDialog({ value, onClose, today, defaultCompany }: { value: Decision | 'new' | null; onClose: () => void; today: string; defaultCompany: string | null }) {
  const app = useApp();
  const companies = useRows('companies', { order: [{ field: 'name', asc: true }] });
  const projects = useRows('projects', { isNull: ['deleted_at'] });
  const blank = { title: '', context: '', choice: '', alternatives: '', rationale: '', expected_outcome: '', company_id: defaultCompany ?? '', project_id: '', decided_on: today, review_on: '', outcome: '', outcome_rating: 0, status: 'decided' as Decision['status'] };
  const [f, setF] = useState(blank);
  useEffect(() => {
    if (value === 'new') setF({ ...blank, company_id: defaultCompany ?? '' });
    else if (value) setF({ title: value.title, context: value.context ?? '', choice: value.choice ?? '', alternatives: value.alternatives ?? '', rationale: value.rationale ?? '', expected_outcome: value.expected_outcome ?? '', company_id: value.company_id ?? '', project_id: value.project_id ?? '', decided_on: value.decided_on, review_on: value.review_on ?? '', outcome: value.outcome ?? '', outcome_rating: value.outcome_rating ?? 0, status: value.status });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  const save = async () => {
    if (!f.title.trim()) return;
    const row = {
      title: f.title.trim(), context: f.context || null, choice: f.choice || null, alternatives: f.alternatives || null, rationale: f.rationale || null, expected_outcome: f.expected_outcome || null,
      company_id: f.company_id || null, project_id: f.project_id || null, decided_on: f.decided_on || today, review_on: f.review_on || null,
      outcome: f.outcome || null, outcome_rating: f.outcome_rating || null, status: f.outcome && f.status === 'decided' ? 'reviewed' as const : f.status,
    };
    if (value === 'new') await app.repo.table('decisions').insert(row);
    else if (value) await app.repo.table('decisions').update(value.id, row);
    onClose();
  };
  const isEdit = value && value !== 'new';
  return (
    <Dialog open={value != null} onOpenChange={(o) => !o && onClose()} title={isEdit ? 'Decisão' : 'Registrar decisão'} wide>
      <div className="grid gap-3 md:grid-cols-2">
        <div className="md:col-span-2"><Field label="Decisão"><Input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="Ex.: Comissão dos afiliados do FlyDelivery" autoFocus /></Field></div>
        <Field label="Contexto"><Textarea rows={3} value={f.context} onChange={(e) => setF({ ...f, context: e.target.value })} placeholder="Qual era a situação?" /></Field>
        <Field label="O que foi decidido"><Textarea rows={3} value={f.choice} onChange={(e) => setF({ ...f, choice: e.target.value })} placeholder="Ex.: 25% recorrente" /></Field>
        <Field label="Alternativas consideradas"><Textarea rows={2} value={f.alternatives} onChange={(e) => setF({ ...f, alternatives: e.target.value })} /></Field>
        <Field label="Justificativa"><Textarea rows={2} value={f.rationale} onChange={(e) => setF({ ...f, rationale: e.target.value })} /></Field>
        <Field label="Resultado esperado"><Textarea rows={2} value={f.expected_outcome} onChange={(e) => setF({ ...f, expected_outcome: e.target.value })} /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Empresa"><Select value={f.company_id} onChange={(e) => setF({ ...f, company_id: e.target.value })}><option value="">—</option>{(companies.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select></Field>
          <Field label="Projeto"><Select value={f.project_id} onChange={(e) => setF({ ...f, project_id: e.target.value })}><option value="">—</option>{(projects.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select></Field>
          <Field label="Data"><Input type="date" value={f.decided_on} onChange={(e) => setF({ ...f, decided_on: e.target.value })} /></Field>
          <Field label="Revisar em"><Input type="date" value={f.review_on} onChange={(e) => setF({ ...f, review_on: e.target.value })} /></Field>
        </div>
        {isEdit && (
          <div className="rounded-xl border border-line p-3 md:col-span-2">
            <p className="label-tech mb-2">Resultado real</p>
            <Textarea rows={2} value={f.outcome} onChange={(e) => setF({ ...f, outcome: e.target.value })} placeholder="O que aconteceu de fato?" aria-label="Resultado real" />
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <span className="flex items-center gap-1" role="radiogroup" aria-label="Avaliação do resultado">
                {[1, 2, 3, 4, 5].map((n) => (
                  <button key={n} role="radio" aria-checked={f.outcome_rating === n} onClick={() => setF({ ...f, outcome_rating: n })} className="cursor-pointer" aria-label={`${n} de 5`}><Star className={cn('h-5 w-5', n <= f.outcome_rating ? 'fill-warn text-warn' : 'text-muted')} /></button>
                ))}
              </span>
              <Select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as Decision['status'] })} className="h-9 w-auto text-xs" aria-label="Situação">{Object.entries(STATUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select>
            </div>
          </div>
        )}
      </div>
      <div className="mt-4 flex justify-between">
        {isEdit ? <Button variant="danger" size="sm" onClick={async () => { if (window.confirm('Excluir esta decisão do diário?')) { await app.repo.table('decisions').remove((value as Decision).id); onClose(); } }}><Trash2 className="h-4 w-4" /> Excluir</Button> : <span />}
        <Button onClick={save} disabled={!f.title.trim()}>Salvar</Button>
      </div>
    </Dialog>
  );
}
