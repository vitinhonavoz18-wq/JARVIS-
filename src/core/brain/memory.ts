import type { Company, UserMemory } from '../types.ts';
import { norm, stem, tokenize } from './search.ts';

/**
 * Consolidação de memórias: identifica a empresa citada e memórias antigas sobre o MESMO assunto
 * com valores diferentes (provável atualização/contradição). A antiga não é apagada: fica marcada
 * como substituída, preservando a origem e a data.
 */
const STOP = new Set(['que', 'sera', 'para', 'com', 'dos', 'das', 'uma', 'lembre', 'lembrese', 'agora', 'sempre', 'jarvis']);

function topicStems(s: string): Set<string> {
  return new Set(tokenize(s).filter((t) => t.length >= 3 && !/^\d/.test(t) && !STOP.has(t)).map(stem));
}
function numbers(s: string): string[] {
  return [...norm(s).matchAll(/\d+(?:[.,]\d+)?\s*%?/g)].map((m) => m[0].replace(/\s/g, ''));
}

export function detectCompany(text: string, companies: Pick<Company, 'id' | 'name'>[]): string | null {
  const n = norm(text);
  const c = [...companies].sort((a, b) => b.name.length - a.name.length).find((c) => {
    const x = norm(c.name).trim();
    return x.length >= 2 && new RegExp(`(^|[^a-z0-9])${x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(n);
  });
  return c?.id ?? null;
}

export function findSuperseded(content: string, companyId: string | null, existing: UserMemory[]): UserMemory[] {
  const topic = topicStems(content);
  const nums = numbers(content);
  if (!nums.length || topic.size < 2) return [];
  return existing.filter((m) => {
    if (!m.active || m.superseded_at || (m.company_id ?? null) !== companyId) return false;
    const other = topicStems(m.content);
    const shared = [...topic].filter((t) => other.has(t)).length;
    if (shared / Math.min(topic.size, other.size) < 0.6) return false;
    const otherNums = numbers(m.content);
    return otherNums.length > 0 && otherNums.join('|') !== nums.join('|');
  });
}
