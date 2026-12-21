import { createClient, type SupabaseClient, type User } from '@supabase/supabase-js';

/**
 * CORS restrito. ALLOWED_ORIGIN aceita UMA origem (https://seu-dominio) ou várias separadas por vírgula.
 * Só a origem exata do app recebe permissão; qualquer outra não recebe cabeçalho CORS e o navegador bloqueia.
 * Sem ALLOWED_ORIGIN o servidor mantém o comportamento antigo ('*') e registra um aviso — configure a secret
 * (ver docs/INTEGRACAO-MUSE.md) para fechar. As rotas servidor-a-servidor (Muse, Siri, n8n, cron) não usam CORS.
 */
export function parseAllowedOrigins(value: string | undefined): string[] | '*' {
  const list = (value ?? '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
  if (!list.length || list.includes('*')) return '*';
  return list;
}
const ORIGINS = parseAllowedOrigins(Deno.env.get('ALLOWED_ORIGIN'));
if (ORIGINS === '*') console.warn(JSON.stringify({ event: 'cors_open', hint: 'defina ALLOWED_ORIGIN com o domínio do app' }));

export function corsFor(origin: string | null): Record<string, string> {
  const base = { 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS', Vary: 'Origin' };
  if (ORIGINS === '*') return { ...base, 'Access-Control-Allow-Origin': '*' };
  if (origin && ORIGINS.includes(origin.replace(/\/$/, ''))) return { ...base, 'Access-Control-Allow-Origin': origin };
  return base; // origem não autorizada: sem Access-Control-Allow-Origin
}

/** Cabeçalhos CORS padrão (uma origem configurada, ou '*' se não configurada). */
export const cors: Record<string, string> = ORIGINS === '*' ? corsFor(null) : { ...corsFor(null), 'Access-Control-Allow-Origin': ORIGINS[0] };

/** Aplica o CORS correto à resposta conforme a origem de CADA requisição (várias origens permitidas). */
export function withCors(handler: (req: Request) => Promise<Response> | Response) {
  return async (req: Request): Promise<Response> => {
    const res = await handler(req);
    const headers = new Headers(res.headers);
    for (const k of ['Access-Control-Allow-Origin', 'Access-Control-Allow-Headers', 'Access-Control-Allow-Methods', 'Vary']) headers.delete(k);
    for (const [k, v] of Object.entries(corsFor(req.headers.get('origin')))) headers.set(k, v);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
}

export function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
}

export function adminClient(): SupabaseClient {
  return createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
}

/** Valida o token do usuário. Nunca confia em dados enviados pelo navegador para identificar quem é. */
export async function requireUser(req: Request): Promise<User | null> {
  const token = req.headers.get('Authorization')?.replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const { data, error } = await adminClient().auth.getUser(token);
  if (error || !data.user) return null;
  return data.user;
}

/** Log sem segredos nem conteúdo pessoal. */
export function log(event: string, data: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ event, at: new Date().toISOString(), ...data }));
}
