/** Converte a resposta do JARVIS em texto natural para ser falado (Siri, navegador, celular). */
export function toSpeakable(text: string): string {
  return text
    .replace(/[•✓⚠*_#>`“”"]/g, '')
    .replace(/\[(.*?)\]/g, '$1')
    .replace(/(\d{1,2})h(\d{2})/g, '$1 e $2')
    .replace(/:\s*\n/g, ': ')
    .replace(/\n+/g, '. ')
    .replace(/\.\s*\./g, '.')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export interface SpeechPart {
  transcript: string;
  isFinal: boolean;
}

/**
 * Junta os trechos do reconhecimento de voz. No Android cada “final” costuma repetir tudo o que já foi dito
 * (“academia”, “academia amanhã”…): concatenar duplicaria as palavras, então o trecho mais longo substitui o anterior.
 */
export function joinTranscript(parts: SpeechPart[]): { final: string; interim: string } {
  const key = (t: string) => t.toLowerCase().replace(/[\s.,!?]+/g, ' ').trim();
  const add = (base: string, next: string) => {
    const text = next.trim();
    if (!text) return base;
    if (!base || key(text) === key(base) || key(text).startsWith(`${key(base)} `)) return text;
    return `${base} ${text}`;
  };
  let final = '';
  let interim = '';
  for (const p of parts) {
    if (p.isFinal) final = add(final, p.transcript);
    else interim = add(interim, p.transcript);
  }
  return { final, interim: interim ? add(final, interim) : final };
}
