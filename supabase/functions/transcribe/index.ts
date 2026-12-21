/**
 * Transcrição de voz para navegadores sem reconhecimento nativo (ex.: Safari/Firefox).
 * O áudio é processado em memória e descartado — nada é armazenado.
 * Requer OPENAI_API_KEY (modelo de transcrição configurável).
 */
import { adminClient, cors, json, requireUser, log, withCors } from '../_shared/http.ts';
import { HARD } from '../_shared/limits.ts';

const MAX_BYTES = 10 * 1024 * 1024;

Deno.serve(withCors(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Método não permitido' }, 405);
  const user = await requireUser(req);
  if (!user) return json({ error: 'Não autenticado' }, 401);
  const key = Deno.env.get('OPENAI_API_KEY');
  if (!key) return json({ error: 'Transcrição no servidor não configurada. Use Chrome/Edge para voz nativa.' }, 503);

  const form = await req.formData().catch(() => null);
  const audio = form?.get('audio');
  if (!(audio instanceof File)) return json({ error: 'Áudio ausente' }, 400);
  if (audio.size > MAX_BYTES) return json({ error: 'Áudio muito longo' }, 413);
  if (!/^audio\//.test(audio.type || 'audio/webm')) return json({ error: 'Formato não suportado' }, 415);

  // Teto rígido de custo: pedidos e bytes por dia, contados no banco antes de chamar o provedor.
  const db = adminClient();
  const reqOk = await db.rpc('usage_reserve', { p_user: user.id, p_field: 'stt_requests', p_amount: 1, p_cap: HARD.sttDailyRequests });
  if (reqOk.error) return json({ error: 'Não foi possível verificar o limite de transcrição. Tente novamente.' }, 503);
  if (!reqOk.data) return json({ error: 'Limite diário de transcrições atingido.' }, 429);
  const bytesOk = await db.rpc('usage_reserve', { p_user: user.id, p_field: 'stt_bytes', p_amount: audio.size, p_cap: HARD.sttDailyBytes });
  if (bytesOk.error || !bytesOk.data) {
    await db.rpc('usage_reserve', { p_user: user.id, p_field: 'stt_requests', p_amount: -1, p_cap: HARD.sttDailyRequests });
    return bytesOk.error ? json({ error: 'Não foi possível verificar o limite de transcrição. Tente novamente.' }, 503) : json({ error: 'Limite diário de áudio atingido.' }, 429);
  }
  const refund = async () => {
    await db.rpc('usage_reserve', { p_user: user.id, p_field: 'stt_requests', p_amount: -1, p_cap: HARD.sttDailyRequests });
    await db.rpc('usage_reserve', { p_user: user.id, p_field: 'stt_bytes', p_amount: -audio.size, p_cap: HARD.sttDailyBytes });
  };

  const body = new FormData();
  const extensions: Record<string, string> = { 'audio/mp4': 'mp4', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/webm': 'webm' };
  const extension = extensions[audio.type.split(';')[0]] ?? 'audio';
  body.append('file', audio, `fala.${extension}`);
  body.append('model', Deno.env.get('OPENAI_TRANSCRIBE_MODEL') ?? 'gpt-4o-mini-transcribe');
  body.append('language', 'pt');
  const res = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body, signal: AbortSignal.timeout(45_000) }).catch(() => null);
  if (!res) {
    await refund();
    return json({ error: 'O serviço de transcrição não respondeu. Tente novamente.' }, 503);
  }
  if (!res.ok) {
    await refund();
    log('transcribe_error', { user: user.id, status: res.status });
    return json({ error: 'Falha na transcrição' }, 502);
  }
  const data = await res.json();
  return json({ text: data.text ?? '' });
}));
