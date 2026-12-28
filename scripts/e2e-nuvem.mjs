/**
 * Sessão no Modo Nuvem quando a rede falha. Usa um servidor de mentira (Auth + REST) neste computador:
 * nenhum dado real é lido ou gravado. Compila uma versão própria em uma pasta temporária.
 * Uso: npm run test:e2e:nuvem
 */
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, preview } from 'vite';
import { chromium } from 'playwright';

const PORT = 55321;
const API = `http://127.0.0.1:${PORT}`;
const uid = randomUUID(), conv = randomUUID();
const user = { id: uid, aud: 'authenticated', role: 'authenticated', email: 'teste@example.com', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const session = (exp) => ({ access_token: `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: uid, exp, role: 'authenticated', aud: 'authenticated' })}.x`, refresh_token: randomUUID(), token_type: 'bearer', expires_in: 3600, expires_at: exp, user });
const db = {
  conversations: [{ id: conv, user_id: uid, title: 'Conversa principal', state: null, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' }],
  conversation_messages: Array.from({ length: 1300 }, (_, i) => ({ id: `m${String(i).padStart(5, '0')}`, user_id: uid, conversation_id: conv, role: i % 2 ? 'assistant' : 'user', content: `mensagem número ${i + 1}`, meta: null, created_at: new Date(1.79e12 + i * 60000).toISOString() })),
};
let down = false;
let aiDown = true;
const hits = {};
const api = createServer((req, res) => {
  const url = new URL(req.url, API); const path = url.pathname;
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*', 'Access-Control-Expose-Headers': '*' };
  const send = (code, body) => { res.writeHead(code, { ...cors, 'Content-Type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
  if (req.method === 'OPTIONS') return send(200, {});
  if (down) return req.socket.destroy();
  let raw = ''; req.on('data', (d) => (raw += d)); req.on('end', () => {
    hits[`${req.method} ${path}`] = (hits[`${req.method} ${path}`] ?? 0) + 1;
    if (path === '/auth/v1/token') return send(200, session(Math.floor(Date.now() / 1000) + 3600));
    if (path === '/auth/v1/user') return send(200, user);
    if (path.startsWith('/auth/')) return send(204);
    if (path === '/functions/v1/ai-chat') return aiDown ? send(500, {}) : send(200, { configured: true });
    if (!path.startsWith('/rest/v1/')) return send(404, {});
    const table = path.slice(9), rows = (db[table] ??= []), one = /object/.test(req.headers.accept ?? '');
    const eq = [...url.searchParams].filter(([, v]) => v.startsWith('eq.'));
    let hit = rows.filter((r) => eq.every(([k, v]) => String(r[k]) === v.slice(3)));
    if (req.method === 'POST') { const row = { id: randomUUID(), created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...JSON.parse(raw) }; rows.push(row); hit = [row]; }
    if (req.method === 'PATCH') hit.forEach((r) => Object.assign(r, JSON.parse(raw)));
    if (req.method === 'GET') {
      const order = (url.searchParams.get('order') ?? '').split(',').filter(Boolean).reverse();
      for (const o of order) { const [k, d] = o.split('.'); hit = [...hit].sort((a, b) => (a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0) * (d === 'desc' ? -1 : 1)); }
      const from = Number(url.searchParams.get('offset') ?? 0); hit = hit.slice(from, from + Math.min(1000, Number(url.searchParams.get('limit') ?? 1000)));
    }
    if (one) return hit.length ? send(200, hit[0]) : send(406, { code: 'PGRST116', message: 'no rows', details: '0 rows' });
    send(200, hit);
  });
}).listen(PORT, '127.0.0.1');

process.env.VITE_SUPABASE_URL = API;
process.env.VITE_SUPABASE_PUBLISHABLE_KEY = 'chave-de-teste';
const outDir = mkdtempSync(join(tmpdir(), 'jarvis-nuvem-'));
await build({ logLevel: 'error', build: { outDir, emptyOutDir: true } });
const site = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 4175 } });
const SITE = site.resolvedUrls.local[0].replace(/\/$/, '');

const results = [];
const out = (n, ok, x = '') => {
  results.push(ok);
  console.log(`${ok ? '✓' : '✗'} ${n}${x ? ` — ${x}` : ''}`);
};
const browser = await chromium.launch({ executablePath: process.env.E2E_CHROMIUM_PATH });
const open = async (exp, path = '/conversar') => {
  const ctx = await browser.newContext({ locale: 'pt-BR', timezoneId: 'America/Bahia' });
  await ctx.addInitScript(([s]) => { if (!localStorage.getItem('seeded')) { localStorage.setItem('seeded', '1'); localStorage.setItem('sb-127-auth-token', s); } }, [JSON.stringify(session(exp))]);
  const page = await ctx.newPage(); await page.goto(SITE + path); return { ctx, page };
};
const now = Math.floor(Date.now() / 1000);
const seen = (l, t = 6000) => l.first().waitFor({ timeout: t }).then(() => true, () => false);
{
  const { ctx, page } = await open(now + 3600);
  out('mensagem mais nova aparece com 1300 no histórico', await seen(page.getByText('mensagem número 1300', { exact: true }), 15000));
  const before = hits['GET /rest/v1/conversation_messages'];
  aiDown = false;
  for (let i = 0; i < 3; i++) {
    await page.evaluate(async () => { for (const v of ['hidden', 'visible']) { Object.defineProperty(document, 'visibilityState', { value: v, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('visibilitychange')); await new Promise((r) => setTimeout(r, 300)); } });
  }
  await page.waitForTimeout(700);
  out('voltar ao app 3 vezes não recarrega a conversa', hits['GET /rest/v1/conversation_messages'] === before, `${before} → ${hits['GET /rest/v1/conversation_messages']}`);
  out('IA volta sozinha após falha na primeira checagem', await seen(page.getByText('IA avançada conectada'), 3000));
  await ctx.close();
}
{
  down = true;
  const { ctx, page } = await open(now - 7200, '/');
  const login = page.getByRole('button', { name: 'Entrar', exact: true });
  const screen = await Promise.race([seen(page.getByRole('button', { name: 'Tentar novamente' }), 20000).then((ok) => ok && 'aviso de conexão'), seen(login, 20000).then((ok) => ok && 'login')]);
  out('sessão vencida sem servidor: avisa em vez de pedir login', screen === 'aviso de conexão', String(screen));
  down = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  out('com a rede de volta, abre sozinho', await seen(page.getByLabel('Comando para o JARVIS'), 25000));
  await ctx.close();
}
{
  down = false;
  const { ctx, page } = await open(now + 3600, '/configuracoes');
  await page.getByRole('button', { name: 'Sair' }).waitFor({ timeout: 15000 });
  down = true;
  await page.getByRole('button', { name: 'Sair' }).click();
  out('sair da conta funciona mesmo sem servidor', await seen(page.getByRole('button', { name: 'Entrar', exact: true }), 15000));
  await ctx.close();
}
await browser.close();
rmSync(outDir, { recursive: true, force: true });
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} verificações da nuvem passaram`);
process.exit(failed ? 1 : 0);
