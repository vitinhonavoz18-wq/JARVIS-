import { describe, expect, it } from 'vitest';
import { joinTranscript } from './speech.ts';

const final = (transcript: string) => ({ transcript, isFinal: true });
const partial = (transcript: string) => ({ transcript, isFinal: false });

describe('trechos do reconhecimento de voz', () => {
  it('Android: finais cumulativos não duplicam a frase', () => {
    expect(joinTranscript([final('academia'), final('academia amanhã'), final('Academia amanhã às 9')]).final).toBe('Academia amanhã às 9');
  });
  it('computador: trechos consecutivos são somados com espaço', () => {
    expect(joinTranscript([final('academia amanhã'), final(' às 9 horas'), partial('me avise')])).toEqual({
      final: 'academia amanhã às 9 horas',
      interim: 'academia amanhã às 9 horas me avise',
    });
  });
  it('palavra que só começa igual não substitui o trecho anterior', () => {
    expect(joinTranscript([final('casa'), final('casaco azul')]).final).toBe('casa casaco azul');
  });
  it('só parcial: aparece na tela, sem virar texto final', () => {
    expect(joinTranscript([partial('mar'), partial('marque')])).toEqual({ final: '', interim: 'mar marque' });
    expect(joinTranscript([])).toEqual({ final: '', interim: '' });
  });
});
