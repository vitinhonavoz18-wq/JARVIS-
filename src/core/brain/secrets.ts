/**
 * JARVIS Guardian — detecção de credenciais em texto comum.
 * Usado para: alertar notas antigas, mascarar prévias e impedir que segredos sigam para a IA.
 */
export interface SecretFinding {
  type: string;
  label: string;
  start: number;
  end: number;
  /** Versão mascarada, segura para exibir. */
  masked: string;
}

const PATTERNS: { type: string; label: string; re: RegExp }[] = [
  { type: 'openai', label: 'Chave OpenAI', re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g },
  { type: 'anthropic', label: 'Chave Anthropic', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { type: 'supabase_pat', label: 'Token Supabase', re: /\bsbp_[A-Za-z0-9]{20,}\b/g },
  { type: 'supabase_secret', label: 'Chave secreta Supabase', re: /\bsb_secret_[A-Za-z0-9_-]{16,}\b/g },
  { type: 'github', label: 'Token GitHub', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/g },
  { type: 'aws', label: 'Chave AWS', re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { type: 'google', label: 'Chave Google', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { type: 'slack', label: 'Token Slack', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g },
  { type: 'stripe', label: 'Chave Stripe', re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { type: 'elevenlabs', label: 'Chave ElevenLabs', re: /\bsk_[a-f0-9]{40,}\b/g },
  { type: 'jwt', label: 'Token JWT', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { type: 'private_key', label: 'Chave privada', re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g },
  { type: 'url_credentials', label: 'Senha em endereço', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{3,}@[^\s]+/gi },
  {
    type: 'labeled',
    label: 'Senha ou token rotulado',
    // "senha: xyz", "senha do painel: xyz", "password=xyz", "token: xyz", "api key: xyz", "pin: 1234"
    re: /\b(?:senha|password|passwd|pwd|pin|token|api[ _-]?key|chave(?: de api| secreta| privada)?|secret|client[ _-]?secret|c[oó]digo de recupera[cç][aã]o)(?:\s+(?:d[oa]s?|de|da conta|for|of)\s+[\wÀ-ÿ.@-]+){0,2}\s*[:=]\s*["']?([^\s"'<>]{4,})/gi,
  },
];

export function maskValue(v: string): string {
  if (v.length <= 6) return '••••';
  return `${v.slice(0, 3)}${'•'.repeat(Math.min(12, v.length - 5))}${v.slice(-2)}`;
}

export function findSecrets(text: string): SecretFinding[] {
  if (!text) return [];
  const found: SecretFinding[] = [];
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    for (const m of text.matchAll(p.re)) {
      const full = m[0];
      // No padrão rotulado, só o valor (grupo 1) é sensível.
      const value = p.type === 'labeled' ? m[1] : full;
      const start = (m.index ?? 0) + (p.type === 'labeled' ? full.lastIndexOf(value) : 0);
      const end = start + value.length;
      if (found.some((f) => start < f.end && end > f.start)) continue;
      found.push({ type: p.type, label: p.label, start, end, masked: maskValue(value) });
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

export function hasSecret(text: string): boolean {
  return findSecrets(text).length > 0;
}

/** Substitui cada credencial por uma versão mascarada (para prévias, logs, notificações e IA). */
export function redactSecrets(text: string): string {
  const f = findSecrets(text);
  if (!f.length) return text;
  let out = '';
  let last = 0;
  for (const s of f) {
    out += text.slice(last, s.start) + `[${s.label.toUpperCase()} OCULTA]`;
    last = s.end;
  }
  return out + text.slice(last);
}
