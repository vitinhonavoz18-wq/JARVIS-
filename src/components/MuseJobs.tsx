import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, RotateCcw, Send, X } from 'lucide-react';
import { gateway, loadMuseJobs } from '@/lib/integrationServices.ts';
import { MUSE_JOB_LABEL, type MuseJob } from '@/core/integration/services.ts';
import { useJarvis } from '@/lib/jarvis.tsx';
import { Badge, Button, Field, Input, Textarea } from '@/components/ui/index.tsx';

const TONE = { queued: 'default', running: 'cyan', waiting_approval: 'warn', succeeded: 'success', failed: 'danger', cancelled: 'default', expired: 'danger' } as const;
const ACTIVE = ['queued', 'running', 'waiting_approval'];

/** Tarefas delegadas ao Muse: pedido, andamento, aprovação de passo crítico e resultado. */
export function MuseJobs({ connected }: { connected: boolean }) {
  const { toast } = useJarvis();
  const [jobs, setJobs] = useState<MuseJob[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [instructions, setInstructions] = useState('');
  const [busy, setBusy] = useState(false);
  const requestId = useRef(crypto.randomUUID()); // repetir após falha de rede não duplica o pedido

  const load = useCallback(() => loadMuseJobs().then((j) => { setJobs(j); setError(null); }, (e: unknown) => setError(e instanceof Error ? e.message : String(e))), []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 20_000);
    return () => clearInterval(t);
  }, [load]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast({ title: 'Não foi possível confirmar a operação', body: e instanceof Error ? e.message : String(e), tone: 'error' });
    } finally {
      await load();
      setBusy(false);
    }
  };
  const send = () => act(async () => {
    await gateway({ action: 'muse_job_create', id: requestId.current, title: title.trim(), instructions: instructions.trim() });
    requestId.current = crypto.randomUUID();
    setTitle('');
    setInstructions('');
  });
  const decide = (j: MuseJob, decision: 'approve' | 'cancel' | 'retry') => act(() => gateway({ action: 'muse_job_decide', id: j.id, decision, expected_updated_at: j.updated_at }));
  const edit = (set: (v: string) => void) => (e: { target: { value: string } }) => { requestId.current = crypto.randomUUID(); set(e.target.value); };

  return (
    <section aria-label="Tarefas delegadas ao Muse" className="space-y-3">
      <h3 className="text-sm font-semibold">Delegar uma tarefa ao Muse</h3>
      <Field label="Título"><Input value={title} maxLength={160} onChange={edit(setTitle)} /></Field>
      <Field label="O que ele deve fazer (não inclua senhas nem chaves)"><Textarea value={instructions} maxLength={4000} rows={3} onChange={edit(setInstructions)} /></Field>
      <Button size="sm" loading={busy} disabled={!connected || !title.trim() || !instructions.trim()} onClick={send}><Send className="h-4 w-4" /> Enviar ao Muse</Button>
      {!connected && <p className="text-xs text-muted">Gere a chave do Muse acima para poder delegar.</p>}
      {error && <p role="alert" className="text-sm text-danger">Não foi possível carregar as tarefas delegadas: {error}</p>}
      {jobs?.map((j) => (
        <div key={j.id} className="space-y-2 rounded-lg border border-line px-3 py-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={TONE[j.status]}>{MUSE_JOB_LABEL[j.status]}</Badge>
            <span className="min-w-0 flex-1 break-words font-medium">{j.title}</span>
            {j.progress !== null && j.status === 'running' && <span className="text-xs text-muted">{j.progress}%</span>}
          </div>
          {j.message && <p className="whitespace-pre-wrap break-words text-muted">{j.message}</p>}
          {j.result && <p className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words scroll-thin">{j.result}</p>}
          <div className="flex flex-wrap gap-2">
            {j.status === 'waiting_approval' && <Button size="sm" disabled={busy} onClick={() => decide(j, 'approve')}><Check className="h-4 w-4" /> Aprovar</Button>}
            {ACTIVE.includes(j.status) && <Button size="sm" variant="outline" disabled={busy} onClick={() => decide(j, 'cancel')}><X className="h-4 w-4" /> Cancelar</Button>}
            {(j.status === 'failed' || j.status === 'expired') && j.attempt < 5 && <Button size="sm" variant="outline" disabled={busy} onClick={() => decide(j, 'retry')}><RotateCcw className="h-4 w-4" /> Enviar de novo</Button>}
          </div>
        </div>
      ))}
      {jobs?.length === 0 && !error && <p className="text-xs text-muted">Nenhuma tarefa delegada ainda.</p>}
    </section>
  );
}
