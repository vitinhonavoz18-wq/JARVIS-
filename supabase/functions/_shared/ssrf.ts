/**
 * Proteção contra SSRF para toda URL fornecida pelo usuário que o servidor vai chamar
 * (webhooks do n8n, conectores de projetos, webhook do Muse).
 *
 * Regras: somente HTTPS, sem credenciais na URL, porta 443, sem hosts internos (localhost, *.internal, nomes sem ponto),
 * sem IPs privados/loopback/link-local/metadata (IPv4 e IPv6), e o DNS é resolvido ANTES de conectar
 * para barrar nomes públicos que apontam para endereços internos. Redirecionamentos NÃO são seguidos.
 *
 * Limite conhecido: entre a verificação do DNS e a conexão o resolvedor do runtime consulta o DNS de novo
 * (janela de “DNS rebinding”). Por isso o redirecionamento é desligado e a lista de hosts é conferida a cada envio.
 */
export class UnsafeUrlError extends Error {
  constructor(readonly reason: string) {
    super(`URL não permitida: ${reason}`);
  }
}

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa', '.intranet', '.corp', '.localdomain'];

function ipv4Parts(h: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  return p.every((n) => n <= 255) ? p : null;
}

export function isPrivateIPv4(p: number[]): boolean {
  const [a, b, c] = p;
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local e metadados de nuvem
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224 // multicast e reservados
  );
}

export function isPrivateIPv6(addr: string): boolean {
  const h = addr.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === '::' || h === '::1') return true;
  // IPv4 mapeado (::ffff:a.b.c.d ou ::ffff:7f00:1)
  const mapped = /^(?:0{0,4}:){0,5}ffff:(.+)$/.exec(h) ?? /^::ffff:(.+)$/.exec(h);
  if (mapped) {
    const rest = mapped[1];
    const v4 = ipv4Parts(rest);
    if (v4) return isPrivateIPv4(v4);
    const hex = rest.split(':').map((x) => parseInt(x, 16));
    if (hex.length === 2 && hex.every((n) => Number.isFinite(n))) return isPrivateIPv4([hex[0] >> 8, hex[0] & 255, hex[1] >> 8, hex[1] & 255]);
    return true;
  }
  const first = parseInt(h.split(':')[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 (ULA)
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
  if (h.startsWith('64:ff9b:')) return true; // NAT64: pode alcançar IPv4 interno
  return false;
}

export function isPrivateAddress(addr: string): boolean {
  const v4 = ipv4Parts(addr);
  if (v4) return isPrivateIPv4(v4);
  return isPrivateIPv6(addr);
}

/** Valida a URL sem rede. Devolve o objeto URL (já normalizado: IPs decimais/hex viram pontilhados). */
export function assertSafeUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new UnsafeUrlError('endereço inválido');
  }
  if (u.protocol !== 'https:') throw new UnsafeUrlError('somente HTTPS');
  if (u.username || u.password) throw new UnsafeUrlError('credenciais na URL');
  if (u.port && u.port !== '443') throw new UnsafeUrlError('somente a porta 443');
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) throw new UnsafeUrlError('host ausente');
  if (host.startsWith('[')) {
    if (isPrivateIPv6(host)) throw new UnsafeUrlError('endereço interno');
    return u;
  }
  if (ipv4Parts(host)) {
    if (isPrivateAddress(host)) throw new UnsafeUrlError('endereço interno');
    return u;
  }
  if (/^[0-9.x]+$/i.test(host)) throw new UnsafeUrlError('endereço numérico inválido');
  if (!host.includes('.')) throw new UnsafeUrlError('host sem domínio');
  if (host === 'localhost' || BLOCKED_SUFFIXES.some((s) => host.endsWith(s)) || host === 'metadata.google.internal') {
    throw new UnsafeUrlError('host interno');
  }
  return u;
}

export type DnsResolver = (host: string, type: 'A' | 'AAAA') => Promise<string[]>;

const defaultResolver: DnsResolver = (host, type) => Deno.resolveDns(host, type);

/** Valida a URL e confere se TODOS os endereços do DNS são públicos. DNS sem resposta = bloqueado. */
export async function assertSafeUrlResolved(raw: string, resolver: DnsResolver = defaultResolver): Promise<URL> {
  const u = assertSafeUrl(raw);
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') || ipv4Parts(host)) return u; // IP literal já conferido
  const [a, aaaa] = await Promise.all([
    resolver(host, 'A').catch(() => [] as string[]),
    resolver(host, 'AAAA').catch(() => [] as string[]),
  ]);
  const all = [...a, ...aaaa];
  if (!all.length) throw new UnsafeUrlError('o endereço não pôde ser resolvido');
  if (all.some(isPrivateAddress)) throw new UnsafeUrlError('o domínio aponta para um endereço interno');
  return u;
}

/** fetch seguro: valida antes, não segue redirecionamentos. */
export async function safeFetch(url: string, init: RequestInit = {}, resolver?: DnsResolver): Promise<Response> {
  await assertSafeUrlResolved(url, resolver);
  return fetch(url, { ...init, redirect: 'manual' });
}
