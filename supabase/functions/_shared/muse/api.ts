/**
 * API de integração Jarvis ↔ Muse — roteador e contrato (servidor; nunca no front).
 * Uma única tabela de rotas alimenta o roteador E o contrato OpenAPI, então os dois não divergem.
 */
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { authenticate, rateLimit, requireScope, type MuseAuth, type MuseEnv, type RateInfo, type Scope } from './auth.ts';
import { WRITE_ACTIONS } from './actions.ts';
import { JobStatusBody, jobStatusPlan } from './jobs.ts';
import * as R from './reads.ts';
import { automationRunPlan, automationsList, connectedProjects, projectActionPlan, projectCapability, savedKeys, type IntegrationServices } from './integrations.ts';
import { ApiError, isUuid, must } from './util.ts';
import { relayApprove, runWrite, undoAudit, type Plan, type PlanCtx, type WriteDeps } from './write.ts';

export interface ApiDeps {
  db: SupabaseClient;
  env: MuseEnv;
  svc: IntegrationServices;
  /** Dependências essenciais prontas (sem dizer qual falta nem expor valores). */
  ready?: () => Promise<boolean>;
  now?: () => Date;
  log?: (event: string, data: Record<string, unknown>) => void;
}

const MAX_BODY = 64 * 1024;
const FN_PREFIX = /^\/(?:functions\/v1\/)?muse-api/;

interface Param { name: string; description: string; enum?: string[] }
interface RouteDef {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  scope: Scope | null;
  tag: string;
  summary: string;
  query?: Param[];
  body?: z.ZodType | null;
  write?: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  handle(c: Ctx): Promise<Response | { status: number; body: Record<string, unknown>; headers?: Record<string, string> } | R.ReadResult>;
}

interface Ctx {
  req: Request;
  deps: ApiDeps;
  db: SupabaseClient;
  auth: MuseAuth;
  now: Date;
  url: URL;
  params: Record<string, string>;
  requestId: string;
  body: Record<string, unknown>;
  dryRun: boolean;
}

const P = {
  limit: { name: 'limit', description: 'Máximo de itens (padrão 50).' },
  q: { name: 'q', description: 'Texto a procurar.' },
};

const readRoute = (path: string, tag: string, summary: string, fn: (c: R.ReadCtx) => Promise<R.ReadResult>, query: Param[] = [P.limit]): RouteDef => ({
  method: 'GET', path, scope: 'jarvis:read', tag, summary, query,
  handle: (c) => fn({ db: c.db, userId: c.auth.userId, now: c.now, query: c.url.searchParams, params: c.params }),
});

const IdemBody = z.strictObject({ input: z.record(z.string(), z.unknown()).default({}) });
const RelayBody = z.strictObject({ user_statement: z.string().trim().min(2).max(300) });

function writeDeps(c: Ctx): WriteDeps {
  return { db: c.db, auth: c.auth, now: c.now, requestId: c.requestId };
}

function writeReq(c: Ctx, body: Record<string, unknown>) {
  return {
    method: c.req.method, path: c.url.pathname.replace(FN_PREFIX, ''), body, dryRun: c.dryRun,
    idemKey: c.req.headers.get('idempotency-key')?.trim() || null, confirmationId: c.req.headers.get('x-confirmation-id')?.trim() || null,
  };
}

const auditUndoPlan = async (pc: PlanCtx, id: string): Promise<Plan> => {
  const a = must(await pc.db.from('muse_audit').select('id,summary,status,reversible,action').eq('id', id).eq('user_id', pc.userId).maybeSingle(), 'consultar auditoria') as Record<string, unknown> | null;
  if (!a) throw new ApiError(404, 'not_found', 'Registro de auditoria não encontrado.');
  if (a.status !== 'applied' || !a.reversible) throw new ApiError(409, 'not_undoable', a.status === 'undone' ? 'Esta ação já foi desfeita.' : 'Esta ação não pode ser desfeita automaticamente.');
  return {
    action: 'audit.undo', summary: `Desfazer: ${a.summary}`, entityType: 'audit', entityId: id, before: { action: a.action, status: a.status }, preview: { undo_of: id }, destructive: true, undo: null,
    apply: async () => {
      const r = await undoAudit(pc.db, pc.userId, id, pc.now);
      return { entityId: id, after: { undone: true, summary: r.summary } };
    },
  };
};

export const ROUTES: RouteDef[] = [
  { method: 'GET', path: '/v1/me', scope: 'jarvis:read', tag: 'Conta', summary: 'Metadados desta chave (escopos, validade, limites). Nunca devolve a chave.',
    handle: async (c) => ({ data: { key_id: c.auth.keyId, scopes: c.auth.scopes, expires_at: c.auth.expiresAt, limits: { read_per_min: c.deps.env.rateReadPerMin, write_per_min: c.deps.env.rateWritePerMin }, server_time: c.now.toISOString() } }) },
  readRoute('/v1/briefing', 'Leitura', 'Briefing do dia (tarefas, agenda, hábitos, radar de pendências e finanças).', R.briefing, [{ name: 'date', description: 'YYYY-MM-DD (padrão: hoje).' }]),
  readRoute('/v1/tasks', 'Leitura', 'Listar tarefas (padrão: em aberto).', R.tasks, [P.limit, { name: 'status', description: 'todo,in_progress,done,cancelled (lista separada por vírgula).' }, { name: 'overdue', description: 'true = só atrasadas.' }, { name: 'priority', description: 'low,medium,high,urgent.' }, { name: 'project_id', description: 'Filtra por projeto.' }, { name: 'due_from', description: 'ISO 8601.' }, { name: 'due_to', description: 'ISO 8601.' }, P.q]),
  readRoute('/v1/tasks/{id}', 'Leitura', 'Detalhe de uma tarefa com subtarefas.', R.taskById, []),
  readRoute('/v1/events', 'Leitura', 'Agenda: eventos (recorrentes já expandidos) num intervalo.', R.events, [{ name: 'from', description: 'YYYY-MM-DD (padrão: hoje).' }, { name: 'to', description: 'YYYY-MM-DD (padrão: +7 dias; máx. 92 dias).' }, P.limit]),
  readRoute('/v1/notes', 'Leitura', 'Notas do Meu Cérebro (busca por texto).', R.notes, [P.limit, P.q, { name: 'folder', description: 'Pasta.' }]),
  readRoute('/v1/notes/{id}', 'Leitura', 'Uma nota completa (texto puro).', R.noteById, []),
  readRoute('/v1/memories', 'Leitura', 'Informações guardadas na memória do Meu Cérebro.', R.memories, [P.limit, P.q]),
  readRoute('/v1/search', 'Leitura', 'Busca unificada (notas, tarefas, eventos, projetos, memórias, metas, dívidas, despesas, alertas) com a origem de cada resultado.', R.search, [{ ...P.q, description: 'Texto da busca (obrigatório).' }, P.limit, { name: 'types', description: 'Filtra tipos: note,task,event,project,memory,goal,debt,expense,alert.' }]),
  readRoute('/v1/projects', 'Leitura', 'Projetos com o andamento das etapas.', R.projects),
  readRoute('/v1/projects/{id}', 'Leitura', 'Projeto com etapas (tarefas) e andamentos registrados.', R.projectById, []),
  readRoute('/v1/routines', 'Leitura', 'Rotinas/hábitos e o progresso da semana.', R.routines, []),
  readRoute('/v1/goals', 'Leitura', 'Metas com percentual (padrão: ativas).', R.goals, [{ name: 'status', description: 'active,achieved,paused,dropped.' }]),
  readRoute('/v1/expenses', 'Leitura', 'Despesas do mês, com totais por moeda e categoria.', R.expenses, [{ name: 'month', description: 'YYYY-MM (padrão: mês atual).' }, { name: 'category', description: 'Categoria.' }, P.limit]),
  readRoute('/v1/debts', 'Leitura', 'Dívidas com valor pago e saldo (padrão: em aberto).', R.debts, [{ name: 'status', description: 'open,paid,cancelled.' }]),
  readRoute('/v1/debts/{id}', 'Leitura', 'Uma dívida com os pagamentos.', R.debtById, []),
  readRoute('/v1/finance/summary', 'Leitura', 'Resumo financeiro: total devido, vencimentos próximos e despesas do mês — somente de registros reais.', R.financeSummary, [{ name: 'days', description: 'Janela de vencimentos próximos (0–90, padrão 7).' }, { name: 'month', description: 'YYYY-MM das despesas.' }]),
  readRoute('/v1/alerts', 'Leitura', 'Alertas (padrão: não lidos).', R.alerts, [P.limit, { name: 'unread', description: 'false = inclui lidos.' }, { name: 'severity', description: 'info,warning,critical.' }]),
  readRoute('/v1/jobs', 'Delegação', 'Tarefas que o Franklin delegou ao Muse (padrão: ativas). Consulte aqui se não recebe webhook.', R.jobs, [P.limit, { name: 'status', description: 'queued,running,waiting_approval,succeeded,failed,cancelled,expired.' }]),
  readRoute('/v1/jobs/{id}', 'Delegação', 'Uma tarefa delegada com o histórico completo.', R.jobById, []),
  {
    method: 'POST', path: '/v1/jobs/{id}/status', scope: 'jarvis:write', tag: 'Delegação', body: JobStatusBody, write: true, idempotent: true,
    summary: 'Informa andamento ou resultado de uma tarefa delegada. Antes de um passo crítico, envie waiting_approval com a pergunta e aguarde o status running.',
    handle: (c) => runWrite(writeDeps(c), writeReq(c, c.body), (pc) => jobStatusPlan(pc, c.body, c.params.id)),
  },
  readRoute('/v1/audit', 'Auditoria', 'Ações feitas pelo Muse (origem “muse”), com estado e se é reversível.', R.audit),
  readRoute('/v1/confirmations/{id}', 'Confirmação', 'Estado de uma confirmação pendente.', R.confirmationById, []),
  readRoute('/v1/integrations/keys', 'Chaves salvas', 'Metadados das chaves salvas no Jarvis: serviço, finalidade, escopos, validade, último uso e se está ativa. NUNCA o valor.', savedKeys, []),
  readRoute('/v1/integrations/projects', 'Chaves salvas', 'Projetos conectados e suas capacidades (sem URL nem token).', connectedProjects, []),
  readRoute('/v1/integrations/automations', 'Chaves salvas', 'Automações registradas (sem URL de webhook nem segredos).', automationsList, []),
  {
    method: 'POST', path: '/v1/confirmations/{id}/relay-approve', scope: 'jarvis:write', tag: 'Confirmação', body: RelayBody, write: true,
    summary: 'Registra a frase de confirmação do Franklin (só vale se ele ativou o modo “repasse” no app).',
    handle: async (c) => {
      if (!isUuid(c.params.id)) throw new ApiError(400, 'invalid_parameter', 'id inválido.');
      const row = await relayApprove(writeDeps(c), c.params.id, String(c.body.user_statement));
      return { status: 200, body: { ok: true, confirmation: row, note: 'Agora repita a chamada original com o cabeçalho X-Confirmation-Id.' } };
    },
  },
  {
    method: 'POST', path: '/v1/audit/{id}/undo', scope: 'jarvis:write', tag: 'Auditoria', body: null, write: true, destructive: true, idempotent: true,
    summary: 'Desfazer uma ação do Muse (exige confirmação).',
    handle: (c) => runWrite(writeDeps(c), writeReq(c, {}), (pc) => auditUndoPlan(pc, c.params.id)),
  },
  {
    method: 'POST', path: '/v1/integrations/projects/{id}/actions/{capability}', scope: 'jarvis:read', tag: 'Chaves salvas', body: IdemBody, write: true, idempotent: true,
    summary: 'Executa uma capacidade de um projeto conectado. O servidor usa o token do projeto por dentro. Risco “read” exige jarvis:read; os demais exigem jarvis:write e confirmação conforme o risco.',
    handle: async (c) => {
      const input = c.body.input as Record<string, unknown>;
      const { risk, project } = await projectCapability(c.db, c.auth.userId, c.params.id, c.params.capability);
      if (risk !== 'read') requireScope(c.auth, 'jarvis:write');
      if (risk === 'read') {
        if (c.dryRun) return { status: 200, body: { ok: true, dry_run: true, applied: false, summary: `Consultar “${c.params.capability}” em “${project.name}”`, requires_confirmation: false } };
        const r = await c.deps.svc.projectAction(c.db, c.auth.userId, c.params.id, c.params.capability, input, false);
        if (!r.ok) throw new ApiError(502, 'connector_error', r.error ?? 'O projeto não respondeu.', { details: { source: r.source } });
        return { status: 200, body: { ok: true, data: r.data, source: r.source, fetched_at: r.fetchedAt } };
      }
      return runWrite(writeDeps(c), writeReq(c, { input }), (pc) => projectActionPlan(pc, c.deps.svc, c.params.id, c.params.capability, input));
    },
  },
  {
    method: 'POST', path: '/v1/integrations/automations/{id}/runs', scope: 'jarvis:write', tag: 'Chaves salvas', body: IdemBody, write: true, idempotent: true,
    summary: 'Dispara uma automação registrada (fila do Jarvis, com retry e idempotência). “Aceito” não significa “concluído”.',
    handle: (c) => runWrite(writeDeps(c), writeReq(c, { input: c.body.input }), (pc) => automationRunPlan(pc, c.deps.svc, c.params.id, c.body.input as Record<string, unknown>)),
  },
  ...WRITE_ACTIONS.map((a): RouteDef => ({
    method: a.method, path: a.path, scope: 'jarvis:write', tag: 'Escrita', summary: a.summary, body: a.schema, write: true, destructive: a.destructive, idempotent: true,
    handle: (c) => runWrite(writeDeps(c), writeReq(c, c.body), (pc) => a.build(pc, c.body, c.params)),
  })),
];

/* ------------------------------ roteamento ------------------------------ */
function match(route: RouteDef, segs: string[]): Record<string, string> | null {
  const rs = route.path.split('/').filter(Boolean);
  if (rs.length !== segs.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < rs.length; i++) {
    const m = /^\{(\w+)\}$/.exec(rs[i]);
    if (m) {
      const v = decodeURIComponent(segs[i]);
      if (m[1] === 'capability' ? !/^[\w.:-]{1,80}$/.test(v) : !isUuid(v)) return null;
      params[m[1]] = v;
    } else if (rs[i] !== segs[i]) return null;
  }
  return params;
}

function baseHeaders(requestId: string, rate?: RateInfo | null, extra: Record<string, string> = {}): Headers {
  const h = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Request-Id': requestId });
  if (rate) {
    h.set('X-RateLimit-Limit', String(rate.limit));
    h.set('X-RateLimit-Remaining', String(rate.remaining));
  }
  for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return h;
}

function errorResponse(e: ApiError, requestId: string, rate?: RateInfo | null): Response {
  return new Response(JSON.stringify({
    ok: false, request_id: requestId,
    error: { code: e.code, message: e.message, retryable: e.opts.retryable ?? false, ...(e.opts.outcomeUnknown ? { outcome_unknown: true } : {}), ...(e.opts.details !== undefined ? { details: e.opts.details } : {}) },
  }), { status: e.status, headers: baseHeaders(requestId, rate, e.opts.headers) });
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  if (req.method === 'GET') return {};
  const text = await req.text();
  if (text.length > MAX_BODY) throw new ApiError(413, 'payload_too_large', `Corpo maior que ${MAX_BODY / 1024} KB.`);
  if (!text.trim()) return {};
  if (!(req.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) throw new ApiError(415, 'unsupported_media_type', 'Envie Content-Type: application/json.');
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new ApiError(400, 'invalid_json', 'JSON inválido.');
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ApiError(400, 'invalid_request', 'O corpo deve ser um objeto JSON.');
  return v as Record<string, unknown>;
}

export async function handle(req: Request, deps: ApiDeps): Promise<Response> {
  const requestId = crypto.randomUUID();
  const now = (deps.now ?? (() => new Date()))();
  const url = new URL(req.url);
  const path = url.pathname.replace(FN_PREFIX, '') || '/';
  let rate: RateInfo | null = null;
  let route: RouteDef | undefined;
  try {
    // Rotas abertas: só o contrato e o “vivo” — nenhum dado.
    if ((path === '/openapi.json' || path === '/v1/openapi.json') && req.method === 'GET') {
      return new Response(JSON.stringify(openApi(url.origin + url.pathname.replace(/\/(v1\/)?openapi\.json$/, ''))), { headers: baseHeaders(requestId, null, { 'Cache-Control': 'public, max-age=300' }) });
    }
    if (path === '/health' && req.method === 'GET') {
      const ready = deps.ready ? await deps.ready().catch(() => false) : true;
      return new Response(JSON.stringify({ ok: true, service: 'jarvis-muse-api', ready }), { headers: baseHeaders(requestId) });
    }

    const segs = path.split('/').filter(Boolean);
    let params: Record<string, string> = {};
    let pathMatched = false;
    for (const r of ROUTES) {
      const m = match(r, segs);
      if (!m) continue;
      pathMatched = true;
      if (r.method === req.method) {
        route = r;
        params = m;
        break;
      }
    }
    if (!route) {
      if (pathMatched) throw new ApiError(405, 'method_not_allowed', 'Método não permitido para esta rota.');
      throw new ApiError(404, 'route_not_found', 'Rota inexistente. Consulte /openapi.json.');
    }

    const auth = await authenticate(req, deps.db, deps.env);
    if (route.scope) requireScope(auth, route.scope);
    rate = await rateLimit(deps.db, auth, route.method === 'GET' ? 'read' : 'write', deps.env);

    let body = await readBody(req);
    const dryRun = url.searchParams.get('dry_run') === 'true' || url.searchParams.get('dry_run') === '1' || body.dry_run === true;
    if ('dry_run' in body) {
      const { dry_run: _d, ...rest } = body;
      body = rest;
    }
    if (route.body) {
      const parsed = route.body.safeParse(body);
      if (!parsed.success) {
        throw new ApiError(400, 'invalid_request', 'Requisição inválida. Nada foi feito.', { details: { issues: parsed.error.issues.slice(0, 10).map((i) => ({ path: i.path.join('.'), message: i.message })) } });
      }
      body = parsed.data as Record<string, unknown>;
    } else if (route.method !== 'GET' && Object.keys(body).length) {
      throw new ApiError(400, 'invalid_request', 'Esta rota não aceita corpo.');
    }

    const out = await route.handle({ req, deps, db: deps.db, auth, now, url, params, requestId, body, dryRun });
    if (out instanceof Response) return out;
    if ('status' in out) return new Response(JSON.stringify({ ...out.body, request_id: (out.body.request_id as string) ?? requestId }), { status: out.status, headers: baseHeaders(requestId, rate, out.headers) });
    const read = out as R.ReadResult;
    return new Response(JSON.stringify({ ok: true, data: read.data, ...(read.meta ?? {}), fetched_at: now.toISOString(), request_id: requestId }), { headers: baseHeaders(requestId, rate) });
  } catch (e) {
    if (e instanceof ApiError) {
      deps.log?.('muse_api_error', { code: e.code, status: e.status, route: route?.path, request_id: requestId });
      return errorResponse(e, requestId, rate);
    }
    deps.log?.('muse_api_exception', { route: route?.path, request_id: requestId, error: e instanceof Error ? e.constructor.name : 'unknown' });
    return errorResponse(new ApiError(500, 'internal_error', 'Erro interno inesperado. Se era uma escrita, o resultado pode ser desconhecido: repita com a mesma Idempotency-Key.', { retryable: true }), requestId, rate);
  }
}

/* ------------------------------ contrato OpenAPI ------------------------------ */
const toSchema = (s: z.ZodType) => z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' });

export function openApi(serverUrl: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  const errorRef = { $ref: '#/components/schemas/Error' };
  for (const r of ROUTES) {
    const pathParams = [...r.path.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: m[1] === 'capability' ? { type: 'string' } : { type: 'string', format: 'uuid' } }));
    const queryParams = (r.query ?? []).map((q) => ({ name: q.name, in: 'query', required: false, description: q.description, schema: { type: 'string' } }));
    const headers: Record<string, unknown>[] = [];
    if (r.idempotent) headers.push({ name: 'Idempotency-Key', in: 'header', required: false, description: 'OBRIGATÓRIA em toda escrita real (8–128 caracteres). Não é exigida em dry_run. Repetir a mesma chave+conteúdo devolve a resposta original sem duplicar.', schema: { type: 'string', minLength: 8, maxLength: 128 } });
    if (r.destructive) headers.push({ name: 'X-Confirmation-Id', in: 'header', required: false, description: 'Id de uma confirmação APROVADA pelo Franklin para esta ação e este conteúdo (uso único, expira).', schema: { type: 'string', format: 'uuid' } });
    const dry = r.write && r.idempotent ? [{ name: 'dry_run', in: 'query', required: false, description: 'true = simula e mostra o que seria feito, sem alterar nada.', schema: { type: 'boolean' } }] : [];
    const op: Record<string, unknown> = {
      tags: [r.tag], summary: r.summary, operationId: `${r.method.toLowerCase()}_${r.path.replace(/[^\w]+/g, '_').replace(/^_|_$/g, '')}`,
      security: [{ bearerAuth: r.scope ? [r.scope] : [] }], parameters: [...pathParams, ...queryParams, ...dry, ...headers],
      responses: {
        [r.write && r.idempotent ? '201' : '200']: { description: 'Sucesso.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Envelope' } } } },
        '400': { description: 'Requisição inválida (nada foi feito).', content: { 'application/json': { schema: errorRef } } },
        '401': { description: 'Chave ausente, inválida, expirada ou revogada.', content: { 'application/json': { schema: errorRef } } },
        '403': { description: 'Escopo insuficiente ou usuário fora da allowlist.', content: { 'application/json': { schema: errorRef } } },
        '429': { description: 'Limite de uso por chave (cabeçalho Retry-After).', content: { 'application/json': { schema: errorRef } } },
        '503': { description: 'Dependência indisponível. Em escritas pode vir com outcome_unknown=true: o resultado é DESCONHECIDO; repita com a mesma Idempotency-Key.', content: { 'application/json': { schema: errorRef } } },
        ...(r.destructive ? { '409': { description: 'confirmation_required / confirmation_pending: aprove a confirmação e repita com X-Confirmation-Id.', content: { 'application/json': { schema: errorRef } } } } : {}),
      },
    };
    if (r.body) op.requestBody = { required: true, content: { 'application/json': { schema: toSchema(r.body) } } };
    if (!r.scope) delete op.security;
    (paths[r.path] ??= {})[r.method.toLowerCase()] = op;
  }
  paths['/openapi.json'] = { get: { tags: ['Contrato'], summary: 'Este contrato (sem chave, sem dados).', security: [], responses: { '200': { description: 'OpenAPI 3.1' } } } };
  paths['/health'] = { get: { tags: ['Contrato'], summary: 'Vivo (sem chave, sem dados).', security: [], responses: { '200': { description: 'ok' } } } };
  return {
    openapi: '3.1.0',
    info: {
      title: 'Jarvis ↔ Muse', version: '1.0.0',
      description: 'API de integração do Jarvis para o Muse (assistente pessoal do Franklin). Usuário único. Autenticação por chave própria (Bearer jmu_…) com escopos jarvis:read e jarvis:write. Toda escrita exige Idempotency-Key e aceita dry_run; exclusão e alteração em massa exigem confirmação aprovada. Erros são estruturados e honestos: consulta com erro nunca vira lista vazia e resultado desconhecido volta como desconhecido.',
    },
    servers: [{ url: serverUrl }],
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', description: 'Chave gerada no Jarvis (Configurações → Muse), guardada no cofre seguro do Muse. Nunca em URL, chat, arquivo ou log.' } },
      schemas: {
        Error: { type: 'object', required: ['ok', 'error'], properties: { ok: { const: false }, request_id: { type: 'string' }, error: { type: 'object', required: ['code', 'message', 'retryable'], properties: { code: { type: 'string' }, message: { type: 'string' }, retryable: { type: 'boolean' }, outcome_unknown: { type: 'boolean' }, details: {} } } } },
        Envelope: { type: 'object', required: ['ok'], properties: { ok: { const: true }, data: {}, request_id: { type: 'string' }, fetched_at: { type: 'string', format: 'date-time' }, dry_run: { type: 'boolean' }, applied: { type: 'boolean' }, replayed: { type: 'boolean' }, audit_id: { type: 'string', format: 'uuid' }, reversible: { type: 'boolean' } }, additionalProperties: true },
      },
    },
    security: [{ bearerAuth: [] }],
    paths,
  };
}
