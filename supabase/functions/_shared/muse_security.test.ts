// SSRF, tetos de custo e CORS (Deno).
import { ok as assert, deepStrictEqual as eq, rejects, throws } from 'node:assert/strict';
Deno.env.set('ALLOWED_ORIGIN', 'https://app.jarvis.test, https://outro.jarvis.test/');
const { assertSafeUrl, assertSafeUrlResolved, isPrivateAddress, safeFetch, UnsafeUrlError } = await import('./ssrf.ts');
const { HARD, capped } = await import('./limits.ts');
const { parseAllowedOrigins, corsFor, withCors } = await import('./http.ts');

Deno.test('SSRF: endereços internos, metadados e formas disfarçadas são bloqueados', () => {
  for (const u of [
    'http://example.com', 'https://localhost/x', 'https://127.0.0.1/', 'https://127.1/', 'https://2130706433/', 'https://0x7f000001/', 'https://017700000001/',
    'https://10.1.2.3/', 'https://172.16.0.1/', 'https://192.168.0.10/', 'https://169.254.169.254/latest/meta-data', 'https://100.64.0.1/', 'https://0.0.0.0/',
    'https://[::1]/', 'https://[fe80::1]/', 'https://[fc00::1]/', 'https://[::ffff:127.0.0.1]/', 'https://metadata.google.internal/', 'https://servico.internal/',
    'https://intranet/', 'https://user:pass@example.com/', 'https://example.com:8443/', 'ftp://example.com/', 'file:///etc/passwd', 'não é url',
  ]) throws(() => assertSafeUrl(u), UnsafeUrlError, `deveria bloquear ${u}`);
  for (const u of ['https://example.com/hook', 'https://8.8.8.8/x', 'https://muse.meudominio.com.br/api']) assert(assertSafeUrl(u));
  assert(isPrivateAddress('10.0.0.1') && isPrivateAddress('::1') && !isPrivateAddress('1.1.1.1'));
});

Deno.test('SSRF: DNS que aponta para rede interna ou não resolve é bloqueado; nunca segue redirecionamento', async () => {
  const pub = (_h: string, t: string) => Promise.resolve(t === 'A' ? ['93.184.216.34'] : []);
  const priv = (_h: string, t: string) => Promise.resolve(t === 'A' ? ['93.184.216.34'] : ['fd00::1']);
  const none = () => Promise.reject(new Error('NXDOMAIN'));
  assert(await assertSafeUrlResolved('https://ok.example.com/', pub));
  await rejects(assertSafeUrlResolved('https://evil.example.com/', priv), UnsafeUrlError);
  await rejects(assertSafeUrlResolved('https://nx.example.com/', none), UnsafeUrlError);
  await rejects(safeFetch('https://169.254.169.254/', {}, pub), UnsafeUrlError);
});

Deno.test('tetos rígidos de custo: configuração só pode baixar o teto, nunca subir', () => {
  eq(capped(5, HARD.aiDailyRequests), 5);
  eq(capped(10_000_000, HARD.aiDailyRequests), HARD.aiDailyRequests);
  for (const bad of [undefined, null, 0, -4, NaN, Infinity]) eq(capped(bad as number, HARD.ttsDailyChars), bad === Infinity ? HARD.ttsDailyChars : HARD.ttsDailyChars);
  eq(HARD.aiMonthlyUsd, 50);
  assert(HARD.sttDailyBytes === 200 * 1024 * 1024);
});

Deno.test('CORS: só as origens configuradas recebem permissão', async () => {
  eq(parseAllowedOrigins(undefined), '*');
  eq(parseAllowedOrigins('  '), '*');
  eq(parseAllowedOrigins('https://a.com/, https://b.com'), ['https://a.com', 'https://b.com']);
  eq(corsFor('https://app.jarvis.test')['Access-Control-Allow-Origin'], 'https://app.jarvis.test');
  eq(corsFor('https://outro.jarvis.test')['Access-Control-Allow-Origin'], 'https://outro.jarvis.test');
  eq(corsFor('https://evil.com')['Access-Control-Allow-Origin'], undefined);
  eq(corsFor(null)['Access-Control-Allow-Origin'], undefined);
  const h = withCors(() => new Response('x', { headers: { 'Access-Control-Allow-Origin': '*' } }));
  eq((await h(new Request('https://f/x', { headers: { Origin: 'https://evil.com' } }))).headers.get('access-control-allow-origin'), null);
  eq((await h(new Request('https://f/x', { headers: { Origin: 'https://app.jarvis.test' } }))).headers.get('access-control-allow-origin'), 'https://app.jarvis.test');
});
