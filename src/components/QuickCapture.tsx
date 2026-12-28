import { useEffect, useRef, useState } from 'react';
import { Mic, Sparkles, CheckSquare, NotebookPen, Lightbulb, CalendarPlus } from 'lucide-react';
import { useJarvis } from '@/lib/jarvis.tsx';
import { Button, Dialog, Textarea } from '@/components/ui/index.tsx';
import { voiceSupport, type ListenHandle } from '@/lib/voice.ts';
import { cn } from '@/lib/cn.ts';
import type { AgentOutput } from '@/core/agent/agent.ts';

type Kind = 'auto' | 'task' | 'note' | 'idea' | 'event';
const KINDS: { v: Kind; label: string; icon: typeof Sparkles }[] = [
  { v: 'auto', label: 'Automático', icon: Sparkles },
  { v: 'task', label: 'Tarefa', icon: CheckSquare },
  { v: 'note', label: 'Nota', icon: NotebookPen },
  { v: 'idea', label: 'Ideia', icon: Lightbulb },
  { v: 'event', label: 'Compromisso', icon: CalendarPlus },
];

/** Caixa de entrada universal: registre qualquer coisa em segundos. */
export function QuickCapture() {
  const { captureOpen, setCaptureOpen, send, busy, confirmProposal, cancelProposal, capturePrefill, dictate, toast } = useJarvis();
  const [text, setText] = useState('');
  const [kind, setKind] = useState<Kind>('auto');
  const [result, setResult] = useState<AgentOutput | null>(null);
  const [rec, setRec] = useState(false);
  const listening = useRef<ListenHandle | null>(null);
  const closing = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!captureOpen) return;
    setResult(null);
    setText(capturePrefill);
    // Ao fechar: solta o microfone e cancela o fechamento automático, que fecharia uma captura nova.
    return () => {
      window.clearTimeout(closing.current);
      listening.current?.abort();
    };
  }, [captureOpen, capturePrefill]);

  const submit = async () => {
    const t = text.trim();
    if (!t) return;
    const prefix: Record<Kind, string> = { auto: '', task: 'crie a tarefa ', note: 'anote que ', idea: 'ideia: ', event: 'marque ' };
    const out = await send(prefix[kind] + t);
    setResult(out);
    if (out && !out.proposal && !out.state.pending && out.actions.every((a) => a.ok) && out.actions.length) {
      setText('');
      closing.current = window.setTimeout(() => setCaptureOpen(false), 1600);
    }
  };

  const toggleDictation = async () => {
    if (listening.current) return listening.current.stop();
    // Continua de onde o texto parou, em vez de apagar o que já foi escrito.
    const before = text.trim();
    const join = (said: string) => [before, said].filter(Boolean).join(' ');
    setRec(true);
    try {
      listening.current = dictate((t) => setText(join(t)));
      const said = await listening.current.result;
      if (said) setText(join(said));
    } catch (e) {
      toast({ title: 'Microfone', body: e instanceof Error ? e.message : String(e), tone: 'error' });
    } finally {
      listening.current = null;
      setRec(false);
    }
  };

  return (
    <Dialog open={captureOpen} onOpenChange={setCaptureOpen} title="Captura rápida" description="Escreva ou dite. O JARVIS identifica se é tarefa, nota, ideia ou compromisso.">
      <div className="mb-3 flex flex-wrap gap-1.5">
        {KINDS.map((k) => (
          <button key={k.v} onClick={() => setKind(k.v)} className={cn('inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition cursor-pointer', kind === k.v ? 'border-cyan/50 bg-cyan/10 text-cyan' : 'border-line text-muted hover:text-ink')}>
            <k.icon className="h-3.5 w-3.5" />
            {k.label}
          </button>
        ))}
      </div>
      <Textarea
        autoFocus
        rows={4}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit();
        }}
        placeholder="Ex.: preciso comprar um presente, estudar IA e tive uma ideia para meu aplicativo"
        aria-label="Texto da captura"
      />
      {result && (
        <div className={cn('mt-3 rounded-xl border p-3 text-sm whitespace-pre-line', result.error ? 'border-danger/40 bg-danger/5' : 'border-cyan/25 bg-cyan/5')}>
          {result.reply}
          {result.proposal && (
            <>
              <ul className="mt-2 space-y-1">
                {result.proposal.items.map((i, k) => (
                  <li key={k}>› {i}</li>
                ))}
              </ul>
              <div className="mt-3 flex gap-2">
                <Button size="sm" loading={busy} onClick={async () => { const out = await confirmProposal(); if (out?.error || !out) return out && setResult(out); setCaptureOpen(false); }}>
                  Confirmar e salvar
                </Button>
                <Button size="sm" variant="outline" onClick={async () => { await cancelProposal(); setResult(null); }}>
                  Cancelar
                </Button>
              </div>
            </>
          )}
        </div>
      )}
      <div className="mt-4 flex items-center justify-between gap-2">
        {voiceSupport.recognition() || voiceSupport.recorder() ? (
          <Button variant="soft" onClick={toggleDictation} aria-pressed={rec}>
            <Mic className={cn('h-4 w-4', rec && 'animate-pulse')} /> {rec ? 'Ouvindo… toque para parar' : 'Ditar'}
          </Button>
        ) : (
          <span />
        )}
        <Button onClick={submit} loading={busy} disabled={!text.trim()}>
          Registrar <kbd className="hidden sm:inline font-mono text-[10px] opacity-70">Ctrl ↵</kbd>
        </Button>
      </div>
    </Dialog>
  );
}
