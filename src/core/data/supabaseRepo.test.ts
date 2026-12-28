import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseRepo } from './supabaseRepo.ts';
import { toSpeakable } from '../speech.ts';

/** Cliente falso que registra os filtros aplicados. */
function fakeClient(calls: string[][]) {
  const builder = (): Record<string, unknown> => {
    const chain: Record<string, unknown> = {};
    const rec = (name: string) => (...args: unknown[]) => {
      calls[calls.length - 1].push(`${name}:${args.map(String).join(',')}`);
      return chain;
    };
    for (const m of ['select', 'eq', 'is', 'in', 'gte', 'lt', 'lte', 'not', 'or', 'order', 'range', 'update', 'delete', 'insert']) chain[m] = rec(m);
    chain.maybeSingle = async () => ({ data: null, error: null });
    chain.single = async () => ({ data: {}, error: null });
    chain.then = (res: (v: unknown) => void) => res({ data: [], error: null });
    return chain;
  };
  return { from: (t: string) => { calls.push([`from:${t}`]); return builder(); } } as unknown as SupabaseClient;
}

describe('SupabaseRepo — filtro por dono em todas as operações', () => {
  it('list, get, update e remove sempre filtram por user_id', async () => {
    const calls: string[][] = [];
    const repo = new SupabaseRepo(fakeClient(calls), 'user-a');
    const t = repo.table('tasks');
    await t.list({ eq: { status: 'todo' } });
    await t.get('x');
    await t.update('x', { title: 'novo', user_id: 'hacker' } as never);
    await t.remove('x');
    expect(calls).toHaveLength(4);
    for (const c of calls) expect(c).toContain('eq:user_id,user-a');
    // O user_id enviado num patch é descartado.
    expect(calls[2].some((x) => x.includes('hacker'))).toBe(false);
  });
});

describe('SupabaseRepo — listas grandes', () => {
  /** Servidor falso com o teto de 1000 linhas por resposta, igual ao do Supabase. */
  const server = (total: number, asked: number[][]) => {
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'order']) chain[m] = () => chain;
    chain.range = async (from: number, to: number) => {
      asked.push([from, to]);
      const size = Math.min(to - from + 1, 1000, Math.max(0, total - from));
      return { data: Array.from({ length: size }, (_, i) => ({ id: from + i })), error: null };
    };
    return { from: () => chain } as unknown as SupabaseClient;
  };

  it('traz todas as linhas além do teto de 1000 do servidor', async () => {
    const asked: number[][] = [];
    const rows = await new SupabaseRepo(server(2350, asked), 'user-a').table('notes').list();
    expect(rows).toHaveLength(2350);
    expect(new Set(rows.map((r) => r.id)).size).toBe(2350);
    expect(asked).toEqual([[0, 999], [1000, 1999], [2000, 2999]]);
  });

  it('respeita o limite pedido com uma única consulta', async () => {
    const asked: number[][] = [];
    expect(await new SupabaseRepo(server(5000, asked), 'user-a').table('notes').list({ limit: 80 })).toHaveLength(80);
    expect(asked).toEqual([[0, 79]]);
  });
});

describe('texto falado', () => {
  it('remove marcadores e lê horários naturalmente', () => {
    expect(toSpeakable('Tarefas hoje (2):\n• Academia — hoje, às 8h30\n• Ler ✓')).toBe('Tarefas hoje (2): Academia — hoje, às 8 e 30. Ler');
  });
});
