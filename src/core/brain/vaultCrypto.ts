/**
 * Cofre do JARVIS — criptografia de ponta a ponta feita NO APARELHO (WebCrypto).
 *  • A chave nasce da senha mestra com PBKDF2-SHA256 (600 mil iterações) e um sal aleatório.
 *  • Cada item é cifrado com AES-256-GCM e um vetor (IV) único.
 *  • O servidor, os logs, a IA e as automações só veem texto cifrado.
 *  • Sem a senha mestra, nem o próprio JARVIS consegue abrir o cofre (não há recuperação).
 */
export const KDF_ITERATIONS = 600_000;
const VERIFIER = 'jarvis-vault-v1';

const enc = new TextEncoder();
const dec = new TextDecoder();

export function toB64(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

export function fromB64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(new ArrayBuffer(n)));
}

export async function deriveKey(passphrase: string, saltB64: string, iterations = KDF_ITERATIONS): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromB64(saltB64), iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false, // chave não exportável
    ['encrypt', 'decrypt'],
  );
}

export async function encrypt(key: CryptoKey, plaintext: string): Promise<{ iv: string; ciphertext: string }> {
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plaintext));
  return { iv: toB64(iv), ciphertext: toB64(ct) };
}

export async function decrypt(key: CryptoKey, iv: string, ciphertext: string): Promise<string> {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(iv) }, key, fromB64(ciphertext));
  return dec.decode(pt);
}

/** Avaliação simples de força da senha mestra. */
export function passphraseIssues(p: string): string[] {
  const issues: string[] = [];
  if (p.length < 12) issues.push('Use pelo menos 12 caracteres (uma frase curta funciona bem).');
  if (/^(.)\1+$/.test(p)) issues.push('Evite repetir o mesmo caractere.');
  if (/^(123456|senha|password|jarvis|qwerty)/i.test(p)) issues.push('Evite senhas comuns.');
  return issues;
}

/** Cria o material do cofre: sal + verificador cifrado (para checar a senha sem guardá-la). */
export async function createVault(passphrase: string, iterations = KDF_ITERATIONS) {
  const salt = toB64(randomBytes(16));
  const key = await deriveKey(passphrase, salt, iterations);
  const v = await encrypt(key, VERIFIER);
  return { key, record: { salt, kdf_iterations: iterations, verifier_iv: v.iv, verifier_ct: v.ciphertext } };
}

/** Abre o cofre: devolve a chave se a senha estiver correta, ou null. */
export async function unlockVault(passphrase: string, rec: { salt: string; kdf_iterations: number; verifier_iv: string; verifier_ct: string }): Promise<CryptoKey | null> {
  const key = await deriveKey(passphrase, rec.salt, rec.kdf_iterations);
  try {
    return (await decrypt(key, rec.verifier_iv, rec.verifier_ct)) === VERIFIER ? key : null;
  } catch {
    return null;
  }
}
