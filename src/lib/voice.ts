/**
 * Voz: reconhecimento (fala → texto), síntese (texto → fala) e palavra de ativação.
 * Tudo roda no navegador, com permissão explícita do microfone. Nada é gravado em segundo plano.
 */
import { supabase } from './supabase.ts';
import { joinTranscript, toSpeakable } from '@/core/speech.ts';

export { toSpeakable };

/* eslint-disable @typescript-eslint/no-explicit-any */
type SR = any;

export function getRecognitionCtor(): (new () => SR) | null {
  const w = window as any;
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export const voiceSupport = {
  recognition: () => Boolean(getRecognitionCtor()),
  recorder: () => typeof MediaRecorder !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia),
  tts: () => typeof window !== 'undefined' && 'speechSynthesis' in window,
};

/**
 * No celular o sistema entrega o microfone a um único consumidor por vez: abrir o medidor de volume
 * junto com o reconhecimento de voz deixa um dos dois sem áudio.
 */
const exclusiveMic = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Mac/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

/** Anima o núcleo pelo ritmo da fala reconhecida, sem abrir o microfone de novo. */
function simulatedLevel(onLevel: (v: number) => void) {
  let level = 0.15;
  const id = window.setInterval(() => {
    level = Math.max(0.15, level * 0.85);
    onLevel(level);
  }, 80);
  return {
    pulse: () => { level = 0.75; },
    close: () => {
      window.clearInterval(id);
      onLevel(0);
    },
  };
}

/** Medidor de volume do microfone para animar o núcleo. */
export async function openMicLevel(onLevel: (v: number) => void): Promise<() => void> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  try {
    const disconnect = meterForStream(stream, onLevel);
    return () => {
      stream.getTracks().forEach((track) => track.stop());
      disconnect();
    };
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop());
    throw error;
  }
}

function meterForStream(stream: MediaStream, onLevel: (v: number) => void) {
  const ctx = new AudioContext();
  const src = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 256;
  src.connect(analyser);
  const buf = new Uint8Array(analyser.frequencyBinCount);
  let raf = 0;
  const tick = () => {
    analyser.getByteFrequencyData(buf);
    let sum = 0;
    for (const v of buf) sum += v;
    onLevel(Math.min(1, sum / buf.length / 90));
    raf = requestAnimationFrame(tick);
  };
  tick();
  return () => {
    cancelAnimationFrame(raf);
    ctx.close().catch(() => {});
    onLevel(0);
  };
}

export interface ListenHandle {
  result: Promise<string>;
  stop(): void;
  abort(): void;
}

/** Escuta uma frase e devolve o texto. */
export function listenOnce(opts: { lang?: string; onInterim?: (t: string) => void; onLevel?: (v: number) => void }): ListenHandle {
  const Ctor = getRecognitionCtor();
  if (!Ctor) return recordAndTranscribe(opts);
  const rec: SR = new Ctor();
  rec.lang = opts.lang ?? 'pt-BR';
  rec.interimResults = true;
  rec.continuous = false;
  rec.maxAlternatives = 1;
  const simulated = opts.onLevel && exclusiveMic() ? simulatedLevel(opts.onLevel) : null;
  let closeMeter: (() => void) | null = simulated?.close ?? null;
  let finished = false;
  const finishMeter = () => {
    finished = true;
    closeMeter?.();
    closeMeter = null;
  };
  let heard = { final: '', interim: '' };
  let aborted = false;
  const result = new Promise<string>((resolve, reject) => {
    rec.onspeechstart = () => simulated?.pulse();
    rec.onresult = (e: any) => {
      heard = joinTranscript(Array.from(e.results as ArrayLike<any>, (r) => ({ transcript: r[0].transcript, isFinal: r.isFinal })));
      simulated?.pulse();
      opts.onInterim?.(heard.interim);
    };
    rec.onerror = (e: any) => {
      finishMeter();
      if (e.error === 'no-speech' || e.error === 'aborted') return resolve('');
      reject(new Error(micErrorMessage(e.error)));
    };
    rec.onend = () => {
      finishMeter();
      // Alguns aparelhos encerram sem marcar o trecho como final: o que foi ouvido não se perde.
      resolve(aborted ? '' : heard.final || heard.interim);
    };
  });

  try {
    rec.start();
    if (opts.onLevel && !simulated) openMicLevel(opts.onLevel).then((close) => {
      if (finished) close();
      else closeMeter = close;
    }).catch(() => {});
  } catch (e) {
    finishMeter();
    return { result: Promise.reject(e), stop() {}, abort() {} };
  }
  return {
    result,
    stop: () => { finishMeter(); rec.stop(); },
    abort: () => {
      aborted = true;
      finishMeter();
      rec.abort();
    },
  };
}

function micErrorMessage(code: string) {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Permissão do microfone negada. Libere o microfone nas configurações do navegador (ícone de cadeado na barra de endereço).';
    case 'audio-capture':
      return 'Nenhum microfone encontrado.';
    case 'network':
      return 'O reconhecimento de voz do navegador precisa de internet.';
    default:
      return `Erro no reconhecimento de voz (${code}).`;
  }
}

/** Alternativa para navegadores sem reconhecimento nativo: grava e envia ao servidor. */
function recordAndTranscribe(opts: { onLevel?: (v: number) => void }): ListenHandle {
  let recorder: MediaRecorder | null = null;
  let stopped = false;
  let aborted = false;
  const result = (async () => {
    if (!supabase) throw new Error('Este navegador não reconhece voz nativamente. Use o Chrome/Edge ou configure a transcrição no servidor.');
    if (!voiceSupport.recorder()) throw new Error('Este navegador não permite gravar áudio.');
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    let stopMeter: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const chunks: Blob[] = [];
    let mime: string;
    try {
      if (stopped) return '';
      recorder = new MediaRecorder(stream);
      mime = recorder.mimeType;
      if (opts.onLevel) {
        try { stopMeter = meterForStream(stream, opts.onLevel); } catch { /* medidor opcional */ }
      }
      recorder.ondataavailable = (event) => chunks.push(event.data);
      await new Promise<void>((resolve, reject) => {
        recorder!.onstop = () => resolve();
        recorder!.onerror = () => reject(new Error('Falha na gravação do microfone.'));
        recorder!.start();
        timer = setTimeout(() => recorder?.state === 'recording' && recorder.stop(), 15000);
      });
    } finally {
      clearTimeout(timer);
      stream.getTracks().forEach((track) => track.stop());
      stopMeter?.();
    }
    if (aborted || !chunks.length) return '';
    const blob = new Blob(chunks, { type: mime || chunks[0].type });
    // O áudio é enviado só para transcrição e não é armazenado.
    const form = new FormData();
    form.append('audio', blob, 'fala.webm');
    const { data, error } = await supabase.functions.invoke('transcribe', { body: form });
    if (error || data?.error) throw new Error(data?.error ?? 'Transcrição indisponível no servidor.');
    return String(data.text ?? '').trim();
  })();
  return {
    result,
    stop: () => { stopped = true; if (recorder?.state === 'recording') recorder.stop(); },
    abort: () => {
      aborted = true;
      stopped = true;
      if (recorder?.state === 'recording') recorder.stop();
    },
  };
}

/* ------------------------------ Fala ------------------------------ */

export function ptVoices(): SpeechSynthesisVoice[] {
  if (!voiceSupport.tts()) return [];
  return speechSynthesis.getVoices().filter((v) => v.lang.toLowerCase().startsWith('pt'));
}


/** Valor de `tts_voice` que escolhe a voz premium do servidor (ElevenLabs). */
export const PREMIUM_VOICE = 'premium:jarvis';
let premiumOff = false; // desliga a tentativa premium nesta sessão se o servidor não estiver configurado
let speechController: AbortController | null = null;

/** Um só elemento de áudio, reaproveitado: no iPhone só toca o que já foi liberado por um toque do usuário. */
let player: HTMLAudioElement | null = null;
let primed = false;
const SILENCE = 'data:audio/wav;base64,UklGRnQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YVAAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgA==';

/**
 * Libera a saída de som. Precisa ser chamada DENTRO de um toque (microfone, “ouvir”, “testar voz”):
 * a resposta chega segundos depois, quando o iPhone já não aceita iniciar áudio por conta própria.
 */
export function primeSpeech() {
  if (primed || !exclusiveMic()) return;
  primed = true;
  if (premiumVoiceAvailable()) {
    player ??= new Audio();
    player.src = SILENCE;
    player.play().catch(() => { primed = false; });
  }
  if (voiceSupport.tts()) speechSynthesis.speak(new SpeechSynthesisUtterance(''));
}

export const premiumVoiceAvailable = () => Boolean(supabase) && !premiumOff;

/** Fala com a voz premium quando escolhida (ou automática no Modo Nuvem); cai para a voz do navegador em falhas. */
export async function speak(text: string, opts: { rate?: number; voice?: string | null; onBoundary?: () => void } = {}): Promise<void> {
  stopSpeaking();
  primeSpeech();
  const controller = new AbortController();
  speechController = controller;
  try {
    const wantsPremium = !opts.voice || opts.voice === PREMIUM_VOICE;
    if (wantsPremium && premiumVoiceAvailable()) {
      const ok = await speakPremium(text, opts, controller.signal).catch(() => false);
      if (ok || controller.signal.aborted) return;
    }
    await speakBrowser(text, { ...opts, voice: opts.voice === PREMIUM_VOICE ? null : opts.voice }, controller.signal);
  } finally {
    if (speechController === controller) speechController = null;
  }
}

async function speakPremium(text: string, opts: { rate?: number; onBoundary?: () => void }, signal: AbortSignal): Promise<boolean> {
  if (!supabase) return false;
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token || signal.aborted) return false;
  // Rede lenta: desiste em 12 s e usa a voz do navegador, em vez de ficar em silêncio.
  const net = new AbortController();
  const cancelNet = () => net.abort();
  signal.addEventListener('abort', cancelNet, { once: true });
  const timer = setTimeout(cancelNet, 12_000);
  const res = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/tts`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, apikey: String(import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? import.meta.env.VITE_SUPABASE_ANON_KEY ?? ''), 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: toSpeakable(text), speed: opts.rate ?? 1 }),
    signal: net.signal,
  }).finally(() => clearTimeout(timer));
  if (res.status === 503) premiumOff = true;
  if (!res.ok || !res.body) return false;

  const audio = (player ??= new Audio());
  let url: string;
  // Streaming: começa a tocar com os primeiros pedaços (Chrome/Edge/Android). Safari recebe o arquivo inteiro.
  if (typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('audio/mpeg')) {
    const ms = new MediaSource();
    url = URL.createObjectURL(ms);
    const body = res.body;
    ms.addEventListener('sourceopen', async () => {
      const sb = ms.addSourceBuffer('audio/mpeg');
      const reader = body.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (sb.updating) await new Promise((r) => sb.addEventListener('updateend', r, { once: true }));
          sb.appendBuffer(value);
        }
        if (sb.updating) await new Promise((r) => sb.addEventListener('updateend', r, { once: true }));
        if (ms.readyState === 'open') ms.endOfStream();
      } catch { /* interrompido */ }
    }, { once: true });
  } else {
    url = URL.createObjectURL(await res.blob());
  }
  audio.src = url;
  return new Promise<boolean>((resolve) => {
    let tick: ReturnType<typeof setInterval> | undefined;
    let finished = false;
    const finish = (played: boolean) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', abort);
      clearInterval(tick);
      audio.onplaying = audio.onended = audio.onerror = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      URL.revokeObjectURL(url);
      resolve(played);
    };
    const abort = () => finish(false);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    audio.onended = () => finish(true);
    audio.onerror = () => finish(false);
    audio.onplaying = () => {
      clearInterval(tick);
      tick = setInterval(() => opts.onBoundary?.(), 120);
    };
    audio.play().catch(() => finish(false));
  });
}

function speakBrowser(text: string, opts: { rate?: number; voice?: string | null; onBoundary?: () => void }, signal: AbortSignal): Promise<void> {
  if (!voiceSupport.tts() || signal.aborted) return Promise.resolve();
  const u = new SpeechSynthesisUtterance(toSpeakable(text).slice(0, 1200));
  u.lang = 'pt-BR';
  u.rate = opts.rate ?? 1;
  const voices = ptVoices();
  const v = voices.find((x) => x.name === opts.voice) ?? voices.find((x) => /pt-BR/i.test(x.lang) && /(google|natural|neural|francisca|antonio)/i.test(x.name)) ?? voices[0];
  if (v) u.voice = v;
  return new Promise((resolve) => {
    // Alguns navegadores não avisam o fim da fala; sem esta conferência o núcleo ficaria “falando” para sempre.
    const started = Date.now();
    const watchdog = setInterval(() => {
      if (Date.now() - started > 3000 && !speechSynthesis.speaking && !speechSynthesis.pending) complete();
    }, 1000);
    const complete = () => {
      clearInterval(watchdog);
      signal.removeEventListener('abort', cancel);
      u.onend = u.onerror = u.onboundary = null;
      resolve();
    };
    const cancel = () => {
      complete();
      speechSynthesis.cancel();
    };
    signal.addEventListener('abort', cancel, { once: true });
    u.onend = complete;
    u.onerror = complete;
    u.onboundary = () => opts.onBoundary?.();
    speechSynthesis.speak(u);
  });
}

/** Interrompe a fala em reprodução e eventuais downloads em andamento. */
export function stopSpeaking() {
  speechController?.abort();
}

/* ------------------------ Palavra de ativação ------------------------ */

/**
 * Escuta contínua por “Jarvis” APENAS com o app aberto e visível, com permissão do usuário.
 * Ao detectar, chama onWake com o restante da frase (se houver).
 */
export class WakeWordListener {
  private rec: SR | null = null;
  private running = false;
  private paused = false;
  private startedAt = 0;
  private quickEnds = 0;
  private restart: ReturnType<typeof setTimeout> | undefined;
  constructor(private onWake: (rest: string) => void, private onState?: (active: boolean) => void) {}

  get supported() {
    return Boolean(getRecognitionCtor());
  }

  start() {
    const Ctor = getRecognitionCtor();
    if (!Ctor || this.running) return;
    this.running = true;
    const rec: SR = new Ctor();
    rec.lang = 'pt-BR';
    rec.continuous = true;
    rec.interimResults = false;
    rec.onresult = (e: any) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const text: string = e.results[i][0].transcript;
        const m = /\b(jarvis|j[áa]rvis|jarves|jarbas)\b[\s,.]*(.*)$/i.exec(text);
        if (m && e.results[i].isFinal) {
          this.pause();
          this.onWake(m[2].trim());
        }
      }
    };
    rec.onend = () => {
      if (!this.running || this.paused || document.visibilityState !== 'visible') return this.onState?.(false);
      // Encerramentos seguidos (sem rede, microfone ocupado) esperam cada vez mais: poupa bateria e bipes.
      this.quickEnds = Date.now() - this.startedAt < 2000 ? this.quickEnds + 1 : 0;
      clearTimeout(this.restart);
      this.restart = setTimeout(() => this.begin(), Math.min(30_000, 300 * 2 ** this.quickEnds));
    };
    rec.onerror = (e: any) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        this.stop();
      }
    };
    this.rec = rec;
    this.begin();
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  private begin() {
    if (!this.running || this.paused || document.visibilityState !== 'visible') return;
    try {
      this.rec?.start();
      this.startedAt = Date.now();
      this.onState?.(true);
    } catch {
      /* já iniciado: o encerramento em curso agenda a volta */
    }
  }

  private onVisibility = () => {
    if (document.visibilityState === 'visible' && this.running && !this.paused) this.resume();
    else if (document.visibilityState !== 'visible') this.rec?.stop();
  };

  pause() {
    this.paused = true;
    clearTimeout(this.restart);
    this.rec?.stop();
    this.onState?.(false);
  }

  resume() {
    if (!this.running) return;
    this.paused = false;
    this.quickEnds = 0;
    this.begin();
  }

  stop() {
    this.running = false;
    this.paused = false;
    clearTimeout(this.restart);
    this.rec?.abort();
    this.rec = null;
    this.onState?.(false);
    document.removeEventListener('visibilitychange', this.onVisibility);
  }
}
