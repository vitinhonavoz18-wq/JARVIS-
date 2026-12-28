import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { runAgent, metaFrom, type AgentOutput, type Attachment } from '@/core/agent/agent.ts';
import type { Conversation, ConversationMessage, Reminder } from '@/core/types.ts';
import { buildBriefing } from '@/core/agent/tools.ts';
import { localDateKey, localDateOf, zonedParts } from '@/core/time.ts';
import { normalizeText } from '@/core/data/repo.ts';
import { uuid } from '@/core/data/memoryRepo.ts';
import { deviceCommand, readDevice } from './device.ts';
import { startProactivity } from './proactivity.ts';
import { useApp } from './app.tsx';
import { listenOnce, premiumVoiceAvailable, primeSpeech, speak, stopSpeaking, voiceSupport, WakeWordListener, type ListenHandle } from './voice.ts';
import { startInAppReminderLoop, syncNativeLocalNotifications } from './notifications.ts';

export type CoreState = 'idle' | 'listening' | 'thinking' | 'speaking' | 'executing' | 'success' | 'error';

export interface Toast {
  id: string;
  title: string;
  body?: string;
  tone?: 'info' | 'success' | 'error' | 'reminder';
}

interface JarvisState {
  core: CoreState;
  level: MutableRefObject<number>;
  interim: string;
  messages: ConversationMessage[];
  busy: boolean;
  conversationReady: boolean;
  send(text: string, opts?: { voice?: boolean; attachments?: Attachment[] }): Promise<AgentOutput | null>;
  confirmProposal(): Promise<AgentOutput | null>;
  cancelProposal(): Promise<void>;
  startListening(): void;
  stopListening(): void;
  /** Dita um texto sem enviar ao assistente. */
  dictate(onInterim?: (t: string) => void): ListenHandle;
  stopSpeaking(): void;
  listening: boolean;
  wakeActive: boolean;
  newConversation(): Promise<void>;
  toasts: Toast[];
  toast(t: Omit<Toast, 'id'>): void;
  dismissToast(id: string): void;
  captureOpen: boolean;
  setCaptureOpen(v: boolean): void;
  /** Abre a captura rápida já preenchida (ex.: texto compartilhado de outro app). */
  openCapture(text?: string): void;
  capturePrefill: string;
  paletteOpen: boolean;
  setPaletteOpen(v: boolean): void;
}

const BRIEFING_KEY = 'jarvis:morning-briefing';

const Ctx = createContext<JarvisState | null>(null);
export function useJarvis() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useJarvis fora do provider');
  return v;
}

/** Executa uma ação da tela e avisa quando ela falha: nenhum toque é perdido em silêncio. */
export function useAttempt() {
  const { toast } = useJarvis();
  return useCallback(async (action: () => Promise<unknown>, failure = 'Não foi possível salvar') => {
    try {
      await action();
      return true;
    } catch (e) {
      toast({ title: failure, body: e instanceof Error ? e.message : 'Confira sua conexão e tente novamente.', tone: 'error' });
      return false;
    }
  }, [toast]);
}

export function JarvisProvider({ children }: { children: ReactNode }) {
  const app = useApp();
  const { repo, prefs, status } = app;
  // Referências sempre atuais: as ações abaixo ficam estáveis e a escuta por voz não reinicia a cada gravação.
  const appRef = useRef(app);
  appRef.current = app;
  const [core, setCore] = useState<CoreState>('idle');
  const [interim, setInterim] = useState('');
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const [wakeActive, setWakeActive] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [capturePrefill, setCapturePrefill] = useState('');
  const openCapture = useCallback((text = '') => {
    setCapturePrefill(text.slice(0, 5000));
    setCaptureOpen(true);
  }, []);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const level = useRef(0);
  const listenRef = useRef<ListenHandle | null>(null);
  const wakeRef = useRef<WakeWordListener | null>(null);
  const convRef = useRef<Conversation | null>(null);
  convRef.current = conversation;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const opening = useRef<Promise<Conversation> | null>(null);

  const toast = useCallback((t: Omit<Toast, 'id'>) => {
    const id = uuid();
    setToasts((x) => [...x.slice(-3), { ...t, id }]);
    window.setTimeout(() => setToasts((x) => x.filter((y) => y.id !== id)), t.tone === 'reminder' ? 15000 : 5000);
  }, []);
  const dismissToast = useCallback((id: string) => setToasts((x) => x.filter((y) => y.id !== id)), []);

  const flash = useCallback((s: CoreState, ms = 1400) => {
    setCore(s);
    window.setTimeout(() => setCore((c) => (c === s ? 'idle' : c)), ms);
  }, []);

  /** Abre a conversa mais recente uma única vez; quem precisar dela espera a mesma abertura. */
  const openConversation = useCallback(() => {
    opening.current ??= (async () => {
      const convs = await repo.table('conversations').list({ order: [{ field: 'updated_at', asc: false }], limit: 1 });
      const conv = convs[0] ?? (await repo.table('conversations').insert({ title: 'Conversa principal', state: null }));
      // As 80 mais recentes, da última para a primeira: o banco nunca corta as mensagens novas.
      const msgs = await repo.table('conversation_messages').list({ eq: { conversation_id: conv.id }, order: [{ field: 'created_at', asc: false }], limit: 80 });
      convRef.current = conv;
      setConversation(conv);
      setMessages(msgs.reverse());
      return conv;
    })().catch((e) => {
      opening.current = null; // permite nova tentativa
      throw e;
    });
    return opening.current;
  }, [repo]);

  useEffect(() => {
    if (status !== 'ready') return;
    const open = () => {
      if (convRef.current) return;
      openConversation().catch(() => toast({ title: 'Não foi possível abrir a conversa', body: 'Vou tentar de novo quando a conexão voltar.', tone: 'error' }));
    };
    open();
    window.addEventListener('online', open);
    return () => window.removeEventListener('online', open);
  }, [status, openConversation, toast]);

  const newConversation = useCallback(async () => {
    try {
      const conv = await repo.table('conversations').insert({ title: 'Nova conversa', state: null });
      convRef.current = conv;
      setConversation(conv);
      setMessages([]);
    } catch (e) {
      toast({ title: 'Não foi possível criar a conversa', body: e instanceof Error ? e.message : String(e), tone: 'error' });
    }
  }, [repo, toast]);

  const memories = useCallback(async (text: string) => {
    if (!appRef.current.prefs.memory_enabled) return [];
    const rows = await repo.table('user_memories').list({ eq: { active: true }, order: [{ field: 'updated_at', asc: false }], limit: 25 });
    const words = new Set(normalizeText(text).match(/\p{L}{4,}/gu));
    return rows.filter((m) => m.category === 'tratamento' || normalizeText(m.content).match(/\p{L}{4,}/gu)?.some((word) => words.has(word)))
      .slice(0, 5).map((m) => m.content.slice(0, 300));
  }, [repo]);

  const resumeWake = useCallback(() => {
    if (!listenRef.current && !sending.current) wakeRef.current?.resume();
  }, []);

  /** Lê a resposta em voz alta sem prender a tela: já dá para digitar ou confirmar enquanto ela toca. */
  const speakReply = useCallback(async (text: string) => {
    const { tts_enabled, tts_rate, tts_voice } = appRef.current.prefs;
    if (tts_enabled && (voiceSupport.tts() || premiumVoiceAvailable())) {
      setCore('speaking');
      await speak(text, { rate: tts_rate, voice: tts_voice, onBoundary: () => { level.current = 0.5; } }).catch(() => {});
      level.current = 0;
      setCore((c) => (c === 'speaking' ? 'idle' : c));
    }
    resumeWake();
  }, [resumeWake]);

  const send = useCallback(
    async (text: string, opts: { voice?: boolean; attachments?: Attachment[] } = {}) => {
      const clean = text.trim();
      if (!clean) return null;
      if (sending.current) {
        // Nunca descarta um pedido em silêncio.
        toast({ title: 'Ainda estou concluindo o pedido anterior', body: `Repita em instantes: “${clean.slice(0, 80)}”`, tone: 'info' });
        return null;
      }
      let spoken = '';
      sending.current = true;
      setBusy(true);
      setCore('thinking');
      stopSpeaking();
      try {
        const conv = convRef.current ?? (await openConversation());
        const { toolCtx, llm } = appRef.current;
        const label = opts.attachments?.length ? `${clean}\n📎 ${opts.attachments.map((a) => a.name).join(', ')}` : clean;
        const userMsg = await repo.table('conversation_messages').insert({ conversation_id: conv.id, role: 'user', content: label.slice(0, 20000), meta: null });
        setMessages((m) => [...m, userMsg]);
        const history = messagesRef.current.filter((m) => m.id !== userMsg.id).slice(-10).map((m) => ({ role: m.role === 'user' ? ('user' as const) : ('assistant' as const), content: m.content.slice(0, 2000) }));
        let out: AgentOutput;
        if (!opts.attachments?.length && deviceCommand(clean)) {
          const info = await readDevice();
          out = {
            reply: `Rede: ${info.connection}. Bateria: ${info.battery}. Armazenamento: ${info.storage}. Veja mais em Dispositivo.`,
            actions: [], proposal: null, state: {}, via: 'local',
          };
        } else out = await runAgent({
          text: clean,
          ctx: toolCtx(opts.voice ? 'voice' : 'ai'),
          state: conv.state,
          history,
          llm,
          loadMemories: () => memories(clean),
          onExecution: (running) => setCore(running ? 'executing' : 'thinking'),
          requestId: userMsg.id,
          conversationId: conv.id,
          attachments: opts.attachments,
          style: (await repo.table('ai_settings').list({ limit: 1 }).catch(() => []))[0]?.response_style,
        });
        const asst = await repo.table('conversation_messages').insert({ conversation_id: conv.id, role: 'assistant', content: out.reply.slice(0, 20000), meta: metaFrom(out) });
        setMessages((m) => [...m, asst]);
        const updated = await repo.table('conversations').update(conv.id, { state: out.state, title: conv.title === 'Nova conversa' ? clean.slice(0, 60) : conv.title });
        convRef.current = updated;
        setConversation(updated);
        if (out.error) flash('error', 2500);
        else if (out.actions.some((a) => a.ok)) flash('success');
        else setCore('idle');
        if (opts.voice) spoken = out.reply;
        syncNativeLocalNotifications(repo).catch(() => {});
        return out;
      } catch (e) {
        flash('error', 2500);
        toast({ title: 'Não foi possível concluir', body: e instanceof Error ? e.message : String(e), tone: 'error' });
        return null;
      } finally {
        sending.current = false;
        setBusy(false);
        if (spoken) void speakReply(spoken);
        else resumeWake();
      }
    },
    [repo, openConversation, memories, speakReply, resumeWake, flash, toast],
  );

  const confirmProposal = useCallback(() => send('Sim, pode executar.'), [send]);
  const cancelProposal = useCallback(async () => {
    await send('Não, cancele.');
  }, [send]);

  const startListening = useCallback(() => {
    if (listenRef.current) return;
    if (!appRef.current.prefs.voice_enabled) return toast({ title: 'Voz desativada', body: 'Ative em Configurações → Voz para falar com o JARVIS.', tone: 'info' });
    if (sending.current) return toast({ title: 'Ainda estou concluindo o pedido anterior', tone: 'info' });
    stopSpeaking();
    primeSpeech();
    wakeRef.current?.pause();
    setListening(true);
    setCore('listening');
    setInterim('');
    const h = listenOnce({ onInterim: setInterim, onLevel: (v) => (level.current = v) });
    listenRef.current = h;
    h.result
      .then(async (text) => {
        if (listenRef.current === h) listenRef.current = null;
        setListening(false);
        setInterim('');
        if (text) await send(text, { voice: true });
        else {
          setCore('idle');
          resumeWake();
        }
      })
      .catch((e) => {
        if (listenRef.current === h) listenRef.current = null;
        setListening(false);
        flash('error', 2500);
        toast({ title: 'Microfone', body: e instanceof Error ? e.message : String(e), tone: 'error' });
        resumeWake();
      });
  }, [send, resumeWake, flash, toast]);

  /** Dita um texto sem enviar (captura rápida, notas), com a palavra de ativação pausada. */
  const dictate = useCallback((onInterim?: (t: string) => void): ListenHandle => {
    listenRef.current?.abort();
    stopSpeaking();
    wakeRef.current?.pause();
    const h = listenOnce({ onInterim });
    listenRef.current = h;
    const result = h.result.finally(() => {
      if (listenRef.current === h) listenRef.current = null;
      resumeWake();
    });
    return { ...h, result };
  }, [resumeWake]);

  const stopListening = useCallback(() => listenRef.current?.stop(), []);

  // Palavra de ativação (somente com permissão e app aberto).
  useEffect(() => {
    if (status !== 'ready' || !prefs.voice_enabled || !prefs.wake_word_enabled) return;
    const w = new WakeWordListener(
      (rest) => {
        if (rest.split(/\s+/).length < 2) startListening();
        else send(rest, { voice: true }).then((out) => out || resumeWake());
      },
      setWakeActive,
    );
    if (!w.supported) return;
    wakeRef.current = w;
    w.start();
    return () => {
      w.stop();
      wakeRef.current = null;
    };
  }, [status, prefs.voice_enabled, prefs.wake_word_enabled, send, startListening, resumeWake]);

  // Lembretes com o app aberto.
  useEffect(() => {
    if (status !== 'ready') return;
    const stop = startInAppReminderLoop(repo, prefs.timezone, (r: Reminder) => {
      toast({ title: `⏰ ${r.title}`, body: r.body ?? undefined, tone: 'reminder' });
    });
    syncNativeLocalNotifications(repo).catch(() => {});
    return stop;
  }, [status, repo, prefs.timezone, toast]);

  useEffect(() => {
    if (status !== 'ready') return;
    return startProactivity(repo, prefs.timezone, (title, body) => toast({ title, body, tone: 'info' }));
  }, [status, repo, prefs.timezone, toast]);

  // Briefing da manhã: uma vez por dia, na primeira abertura entre 5h e meio-dia.
  useEffect(() => {
    if (status !== 'ready' || !prefs.morning_briefing) return;
    const greet = async () => {
      const now = new Date();
      const { hour } = zonedParts(now, prefs.timezone);
      const key = localDateKey(localDateOf(now, prefs.timezone));
      if (document.visibilityState !== 'visible' || hour < 5 || hour >= 12 || localStorage.getItem(BRIEFING_KEY) === key) return;
      localStorage.setItem(BRIEFING_KEY, key);
      try {
        const b = await buildBriefing(appRef.current.toolCtx(), key);
        toast({ title: b.greeting, body: b.facts.join(' '), tone: 'reminder' });
      } catch {
        localStorage.removeItem(BRIEFING_KEY); // sem rede agora: tenta de novo na próxima abertura
      }
    };
    greet();
    document.addEventListener('visibilitychange', greet);
    return () => document.removeEventListener('visibilitychange', greet);
  }, [status, prefs.morning_briefing, prefs.timezone, toast]);

  // Atalhos de teclado globais.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen(true);
      } else if (mod && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        openCapture();
      } else if (mod && e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        startListening();
      } else if (e.key === 'Escape') {
        stopSpeaking();
        listenRef.current?.abort();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [startListening, openCapture]);

  const value = useMemo<JarvisState>(
    () => ({
      core, level, interim, messages, busy, conversationReady: Boolean(conversation), send, confirmProposal, cancelProposal, startListening, stopListening, dictate,
      stopSpeaking: () => {
        stopSpeaking();
        setCore('idle');
      },
      listening, wakeActive, newConversation, toasts, toast, dismissToast, captureOpen, setCaptureOpen, openCapture, capturePrefill, paletteOpen, setPaletteOpen,
    }),
    [core, interim, messages, conversation, busy, send, confirmProposal, cancelProposal, startListening, stopListening, dictate, listening, wakeActive, newConversation, toasts, toast, dismissToast, captureOpen, openCapture, capturePrefill, paletteOpen],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
