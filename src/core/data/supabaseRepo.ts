import type { SupabaseClient } from '@supabase/supabase-js';
import type { TableMap, TableName } from '../types.ts';
import type { Query, Repo, Table } from './repo.ts';

/** O Supabase devolve no máximo 1000 linhas por consulta, sem avisar que cortou o resto. */
const PAGE = 1000;

/**
 * Repositório na nuvem. A segurança principal é o RLS do banco; além disso, toda consulta filtra
 * explicitamente por user_id (defesa em profundidade — essencial quando o servidor usa a chave de serviço).
 */
export class SupabaseRepo implements Repo {
  readonly mode = 'cloud' as const;
  constructor(private sb: SupabaseClient, readonly userId: string) {}

  table<K extends TableName>(name: K): Table<TableMap[K]> {
    type T = TableMap[K];
    const sb = this.sb;
    const userId = this.userId;
    const fail = (e: { message: string } | null) => {
      if (e) throw new Error(e.message);
    };
    const page = async (q: Query<T>, from: number, size: number): Promise<T[]> => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let b: any = sb.from(name).select('*').eq('user_id', userId);
      for (const [k, v] of Object.entries(q.eq ?? {})) b = v === null ? b.is(k, null) : b.eq(k, v);
      for (const [k, v] of Object.entries(q.in ?? {})) b = b.in(k, v as unknown[]);
      for (const [k, v] of Object.entries(q.gte ?? {})) b = b.gte(k, v);
      for (const [k, v] of Object.entries(q.lt ?? {})) b = b.lt(k, v);
      for (const [k, v] of Object.entries(q.lte ?? {})) b = b.lte(k, v);
      for (const k of q.isNull ?? []) b = b.is(k as string, null);
      for (const k of q.notNull ?? []) b = b.not(k as string, 'is', null);
      if (q.search?.q.trim()) {
        // Remove caracteres que poderiam alterar o filtro PostgREST.
        const term = q.search.q.replace(/[%,()*\\]/g, ' ').trim();
        const words = term.split(/\s+/).filter(Boolean).slice(0, 6);
        for (const w of words) {
          const ors = q.search.fields
            .filter((f) => !['tags', 'participants'].includes(f as string))
            .map((f) => `${String(f)}.ilike.%${w}%`);
          b = b.or(ors.join(','));
        }
      }
      for (const o of q.order ?? []) b = b.order(o.field as string, { ascending: o.asc !== false, nullsFirst: false });
      // Desempate fixo: sem ele, páginas diferentes poderiam repetir ou pular linhas.
      b = b.order('id');
      const { data, error } = await b.range(from, from + size - 1);
      fail(error);
      return (data ?? []) as T[];
    };
    return {
      async list(q: Query<T> = {}) {
        const out: T[] = [];
        for (;;) {
          const want = Math.min(PAGE, (q.limit ?? Infinity) - out.length);
          if (want <= 0) return out;
          const rows = await page(q, out.length, want);
          out.push(...rows);
          if (rows.length < want) return out;
        }
      },
      async get(id) {
        const { data, error } = await sb.from(name).select('*').eq('id', id).eq('user_id', userId).maybeSingle();
        fail(error);
        return (data as T) ?? null;
      },
      async insert(row) {
        const { data, error } = await sb.from(name).insert({ ...row, user_id: userId }).select('*').single();
        fail(error);
        return data as T;
      },
      async update(id, patch) {
        const { id: _i, user_id: _u, created_at: _c, updated_at: _up, ...safe } = patch as Record<string, unknown>;
        const { data, error } = await sb.from(name).update(safe).eq('id', id).eq('user_id', userId).select('*').single();
        fail(error);
        return data as T;
      },
      async remove(id) {
        const { error } = await sb.from(name).delete().eq('id', id).eq('user_id', userId);
        fail(error);
      },
    };
  }
}
