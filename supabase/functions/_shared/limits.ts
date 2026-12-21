/**
 * Tetos RÍGIDOS de custo. As configurações do usuário (ai_settings) e as variáveis de ambiente só podem
 * ficar abaixo destes valores — nunca acima — e o consumo é contado no banco (atômico, sobrevive a reinício).
 */
export const HARD = {
  aiDailyRequests: 1000,
  aiDailyTokens: 3_000_000, // entrada + saída; vale mesmo sem tabela de preços
  aiMonthlyUsd: 50,
  ttsDailyChars: 30_000,
  sttDailyRequests: 100,
  sttDailyBytes: 200 * 1024 * 1024,
} as const;

/** Valor efetivo: o menor entre o pedido (env/usuário) e o teto. Valor inválido cai no teto. */
export function capped(requested: number | null | undefined, hard: number): number {
  return typeof requested === 'number' && Number.isFinite(requested) && requested > 0 ? Math.min(requested, hard) : hard;
}
