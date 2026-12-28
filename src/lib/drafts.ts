import type { Note } from '@/core/types.ts';

/** Rascunhos de notas que ainda não chegaram ao banco. Ficam só neste aparelho e somem ao salvar ou ao sair da conta. */
const PREFIX = 'jarvis:rascunho:';

export function readDraft(noteId: string): Partial<Note> | null {
  try {
    return JSON.parse(localStorage.getItem(PREFIX + noteId) ?? 'null');
  } catch {
    return null;
  }
}

export function writeDraft(noteId: string, patch: Partial<Note>) {
  try {
    localStorage.setItem(PREFIX + noteId, JSON.stringify(patch));
  } catch {
    /* armazenamento cheio: o texto continua na tela e a tentativa de salvar se repete */
  }
}

export const clearDraft = (noteId: string) => localStorage.removeItem(PREFIX + noteId);

export function clearAllDrafts() {
  for (const key of Object.keys(localStorage)) if (key.startsWith(PREFIX)) localStorage.removeItem(key);
}
