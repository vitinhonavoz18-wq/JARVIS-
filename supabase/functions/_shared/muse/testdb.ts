/**
 * Banco em memória com a API do supabase-js usada pela integração com o Muse (apenas para testes).
 * Projeta as colunas pedidas em select(): se o código pedir uma coluna secreta ela APARECE no resultado — e o teste pega.
 */
type Row = Record<string, unknown>;
export interface FakeError { code?: string; message: string }

export class FakeDb {
  /** Relógio simulado (ms) usado pelas RPCs de fila; se ausente, usa o relógio real. */
  nowMs?: number;
  /** Dono registrado no banco (owner_lock.owner_id). */
  ownerId: string | null = null;
  tables: Record<string, Row[]> = {};
  selects: { table: string; cols: string }[] = [];
  /** Falhas injetadas: { table, op } → erro devolvido uma vez. */
  failures: { table: string; op: string; error: FakeError; times: number }[] = [];
  rateCounts = new Map<string, number>();
  rpcFail: Record<string, FakeError> = {};

  T(name: string): Row[] {
    return (this.tables[name] ??= []);
  }
  seed(name: string, rows: Row[]) {
    for (const r of rows) this.T(name).push({ id: crypto.randomUUID(), created_at: new Date().toISOString(), ...r });
  }
  failOnce(table: string, op: string, error: FakeError, times = 1) {
    this.failures.push({ table, op, error, times });
  }
  private takeFailure(table: string, op: string) {
    const f = this.failures.find((x) => x.table === table && x.op === op && x.times > 0);
    if (!f) return null;
    f.times--;
    return f.error;
  }

  from(table: string) {
    const db = this;
    let op: 'select' | 'insert' | 'update' | 'delete' | 'upsert' = 'select';
    let cols = '*';
    let payload: Row | Row[] | null = null;
    let opts: { onConflict?: string; ignoreDuplicates?: boolean } = {};
    let head = false;
    let wantCount = false;
    let single: 'single' | 'maybe' | null = null;
    let returning = false;
    const filters: ((r: Row) => boolean)[] = [];
    let orderBy: { col: string; asc: boolean }[] = [];
    let skip = 0;
    let lim: number | null = null;

    const exec = (): { data: unknown; error: FakeError | null; count?: number } => {
      const injected = db.takeFailure(table, op);
      if (injected) return { data: null, error: injected };
      const rows = db.T(table);
      const project = (r: Row) => {
        if (cols === '*') return { ...r };
        const out: Row = {};
        for (const c of cols.split(',').map((x) => x.trim()).filter(Boolean)) out[c] = r[c] ?? null;
        return out;
      };
      const finish = (list: Row[], count?: number) => {
        let out = list;
        for (const o of [...orderBy].reverse()) {
          out = [...out].sort((a, b) => {
            const av = a[o.col], bv = b[o.col];
            if (av == null && bv == null) return 0;
            if (av == null) return 1;
            if (bv == null) return -1;
            return (av! < bv! ? -1 : av! > bv! ? 1 : 0) * (o.asc ? 1 : -1);
          });
        }
        out = out.slice(skip, lim === null ? undefined : skip + lim);
        const projected = out.map(project);
        if (head) return { data: null, error: null, count: count ?? list.length };
        if (single) {
          if (projected.length === 0) return single === 'single' ? { data: null, error: { code: 'PGRST116', message: 'no rows' } } : { data: null, error: null };
          return { data: projected[0], error: null };
        }
        return { data: projected, error: null, ...(wantCount ? { count: count ?? list.length } : {}) };
      };
      if (op === 'select') return finish(rows.filter((r) => filters.every((f) => f(r))));
      if (op === 'insert' || op === 'upsert') {
        const list = Array.isArray(payload) ? payload : [payload!];
        const inserted: Row[] = [];
        for (const p of list) {
          if (op === 'upsert' && opts.onConflict) {
            const keys = opts.onConflict.split(',');
            const ex = rows.find((r) => keys.every((k) => r[k] === p[k]));
            if (ex) {
              if (!opts.ignoreDuplicates) {
                Object.assign(ex, p);
                inserted.push(ex);
              }
              continue;
            }
          }
          const dup = db.uniqueViolation(table, p);
          if (dup) return { data: null, error: dup };
          const hookErr = db.beforeInsert(table, p);
          if (hookErr) return { data: null, error: hookErr };
          const row: Row = { id: crypto.randomUUID(), created_at: new Date().toISOString(), ...db.defaults(table), ...p };
          rows.push(row);
          db.afterInsert(table, row);
          inserted.push(row);
        }
        return returning || single ? finish(inserted) : { data: null, error: null };
      }
      const hit = rows.filter((r) => filters.every((f) => f(r)));
      if (op === 'update') {
        if (table === 'muse_confirmations') {
          // transições decididas no servidor/RLS são simuladas pelos testes diretamente
        }
        hit.forEach((r) => Object.assign(r, payload));
        return returning || single ? finish(hit) : { data: null, error: null };
      }
      db.tables[table] = rows.filter((r) => !hit.includes(r));
      return returning ? finish(hit) : { data: null, error: null };
    };

    const b: Record<string, unknown> = {
      select: (c = '*', o?: { count?: string; head?: boolean }) => {
        if (op === 'select') db.selects.push({ table, cols: c });
        cols = c;
        returning = true;
        head = Boolean(o?.head);
        wantCount = Boolean(o?.count);
        return b;
      },
      insert: (p: Row | Row[]) => { op = 'insert'; payload = p; return b; },
      upsert: (p: Row | Row[], o: typeof opts = {}) => { op = 'upsert'; payload = p; opts = o; return b; },
      update: (p: Row) => { op = 'update'; payload = p; return b; },
      delete: () => { op = 'delete'; return b; },
      eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return b; },
      neq: (k: string, v: unknown) => { filters.push((r) => r[k] !== v); return b; },
      in: (k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])); return b; },
      is: (k: string, v: unknown) => { filters.push((r) => (v === null ? r[k] == null : r[k] === v)); return b; },
      not: (k: string, o: string, v: unknown) => { filters.push((r) => (o === 'is' && v === null ? r[k] != null : r[k] !== v)); return b; },
      gt: (k: string, v: unknown) => { filters.push((r) => r[k] != null && (r[k] as string) > (v as string)); return b; },
      gte: (k: string, v: unknown) => { filters.push((r) => r[k] != null && (r[k] as string) >= (v as string)); return b; },
      lt: (k: string, v: unknown) => { filters.push((r) => r[k] != null && (r[k] as string) < (v as string)); return b; },
      lte: (k: string, v: unknown) => { filters.push((r) => r[k] != null && (r[k] as string) <= (v as string)); return b; },
      ilike: (k: string, pat: string) => { const t = pat.replace(/%/g, '').toLowerCase(); filters.push((r) => String(r[k] ?? '').toLowerCase().includes(t)); return b; },
      or: (expr: string) => {
        const parts = expr.split(',').map((p) => /^(\w+)\.ilike\.%(.*)%$/.exec(p));
        filters.push((r) => parts.some((m) => m && String(r[m[1]] ?? '').toLowerCase().includes(m[2].toLowerCase())));
        return b;
      },
      order: (col: string, o: { ascending?: boolean } = {}) => { orderBy.push({ col, asc: o.ascending !== false }); return b; },
      limit: (n: number) => { lim = n; return b; },
      range: (from: number, to: number) => { skip = from; lim = to - from + 1; return b; },
      single: () => { single = 'single'; return b; },
      maybeSingle: () => { single = 'maybe'; return b; },
      then: (res: (v: unknown) => void, rej?: (e: unknown) => void) => Promise.resolve().then(exec).then(res, rej),
    };
    return b;
  }

  uniqueViolation(table: string, p: Row): FakeError | null {
    const rows = this.T(table);
    const uniq: Record<string, string[][]> = {
      muse_idempotency: [['user_id', 'idem_key']], muse_outbox: [['user_id', 'correlation_id']], debt_payments: [['id']], tasks: [['id']], notes: [['id']], calendar_events: [['id']],
      reminders: [['id']], expenses: [['id']], debts: [['id']], goals: [['id']], project_updates: [['id']], user_memories: [['id']], muse_jobs: [['id']], muse_audit: [['id']],
    };
    for (const u of uniq[table] ?? []) {
      if (u.every((k) => p[k] !== undefined) && rows.some((r) => u.every((k) => r[k] === p[k]))) return { code: '23505', message: 'duplicate key value' };
    }
    return null;
  }
  defaults(table: string): Row {
    const d: Record<string, Row> = {
      tasks: { status: 'todo', priority: 'medium', deleted_at: null, recurrence: null, completed_at: null },
      debts: { status: 'open' }, muse_jobs: { status: 'queued', attempt: 1 }, muse_confirmations: { status: 'pending' }, muse_outbox: { status: 'queued', attempts: 0 }, notes: { deleted_at: null }, calendar_events: { deleted_at: null },
    };
    return d[table] ?? {};
  }
  /** Gatilhos do banco emulados (debt_payment_guard). */
  beforeInsert(table: string, p: Row): FakeError | null {
    if (table === 'debt_payments') {
      const debt = this.T('debts').find((d) => d.id === p.debt_id && d.user_id === p.user_id);
      if (!debt) return { code: 'P0001', message: 'dívida não encontrada' };
      if (debt.status !== 'open') return { code: 'P0001', message: 'dívida não está em aberto' };
      const paid = this.T('debt_payments').filter((x) => x.debt_id === p.debt_id).reduce((a, x) => a + Math.round(Number(x.amount) * 100), 0);
      if (paid + Math.round(Number(p.amount) * 100) > Math.round(Number(debt.original_amount) * 100)) return { code: 'P0422', message: 'pagamento maior que o saldo da dívida' };
    }
    return null;
  }
  afterInsert(table: string, row: Row) {
    if (table === 'debt_payments') {
      const debt = this.T('debts').find((d) => d.id === row.debt_id)!;
      const paid = this.T('debt_payments').filter((x) => x.debt_id === row.debt_id).reduce((a, x) => a + Math.round(Number(x.amount) * 100), 0);
      if (paid >= Math.round(Number(debt.original_amount) * 100)) debt.status = 'paid';
    }
  }

  async rpc(name: string, args: Record<string, unknown>): Promise<{ data: unknown; error: FakeError | null }> {
    const fail = this.rpcFail[name];
    if (fail) return { data: null, error: fail };
    const now = this.nowMs ?? Date.now();
    switch (name) {
      case 'use_muse_key': {
        const r = this.T('api_tokens').find((t) => t.token_hash === args.p_hash && t.kind === 'muse');
        if (!r) return { data: { status: 'invalid' }, error: null };
        if (r.revoked_at) return { data: { status: 'revoked' }, error: null };
        if (r.expires_at && new Date(r.expires_at as string).getTime() <= now) return { data: { status: 'expired' }, error: null };
        r.last_used_at = new Date().toISOString();
        r.uses_count = Number(r.uses_count ?? 0) + 1;
        return { data: { status: 'ok', user_id: r.user_id, key_id: r.id, scopes: r.scopes, expires_at: r.expires_at }, error: null };
      }
      case 'muse_rate_hit': {
        const k = `${args.p_key}:${args.p_bucket}`;
        const n = (this.rateCounts.get(k) ?? 0) + 1;
        this.rateCounts.set(k, n);
        return { data: { allowed: n <= (args.p_limit as number), limit: args.p_limit, remaining: Math.max(0, (args.p_limit as number) - n), retry_after: 30 }, error: null };
      }
      case 'muse_idem_begin': {
        const rows = this.T('muse_idempotency');
        const ex = rows.find((r) => r.user_id === args.p_user && r.idem_key === args.p_idem);
        if (!ex) {
          rows.push({ id: crypto.randomUUID(), user_id: args.p_user, key_id: args.p_key, idem_key: args.p_idem, request_hash: args.p_hash, status: 'in_progress', started_at: new Date().toISOString(), confirmation_id: null });
          return { data: { state: 'new' }, error: null };
        }
        if (ex.request_hash !== args.p_hash) return { data: { state: 'hash_mismatch' }, error: null };
        if (ex.status === 'done') return { data: { state: 'replay', response_status: ex.response_status, response: ex.response }, error: null };
        if (new Date(ex.started_at as string).getTime() < now - (args.p_stale as number) * 1000) {
          ex.started_at = new Date().toISOString();
          return { data: { state: 'takeover', confirmation_id: ex.confirmation_id }, error: null };
        }
        return { data: { state: 'in_progress', retry_after: 5 }, error: null };
      }
      case 'muse_consume_confirmation': {
        const c = this.T('muse_confirmations').find((x) => x.id === args.p_id && x.user_id === args.p_user);
        if (!c) return { data: { ok: false, reason: 'not_found' }, error: null };
        if (c.action !== args.p_action || c.content_hash !== args.p_hash) return { data: { ok: false, reason: 'mismatch' }, error: null };
        if (c.status === 'consumed') return { data: { ok: false, reason: 'already_used' }, error: null };
        if (c.status === 'rejected') return { data: { ok: false, reason: 'rejected' }, error: null };
        if (new Date(c.expires_at as string).getTime() <= now) return { data: { ok: false, reason: 'expired' }, error: null };
        if (c.status !== 'approved') return { data: { ok: false, reason: 'not_approved' }, error: null };
        c.status = 'consumed';
        c.consumed_at = new Date().toISOString();
        return { data: { ok: true }, error: null };
      }
      case 'muse_owner_id':
        return { data: this.ownerId, error: null };
      case 'claim_muse_outbox': {
        const due = this.T('muse_outbox').filter((e) => e.status === 'queued' && new Date(e.next_attempt_at as string ?? 0).getTime() <= now);
        due.forEach((e) => { e.status = 'sending'; e.attempts = Number(e.attempts) + 1; });
        return { data: due.map((e) => ({ ...e })), error: null };
      }
      default:
        return { data: null, error: { code: '42883', message: `rpc ${name} não simulada` } };
    }
  }
}

export async function sha256(s: string) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
