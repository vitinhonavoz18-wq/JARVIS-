/**
 * API de integração Jarvis ↔ Muse.
 *
 *   https://<projeto>.supabase.co/functions/v1/muse-api/...
 *   GET /openapi.json          (sem chave: só o contrato)
 *   Authorization: Bearer jmu_...   (chave gerada em Configurações → Muse)
 *
 * Servidor-a-servidor: sem CORS. Autenticação própria (não usa o JWT do app): verify_jwt = false no config.toml.
 * Contrato completo: GET /openapi.json  •  Guia: docs/INTEGRACAO-MUSE.md
 */
import { adminClient, log } from '../_shared/http.ts';
import { createServerServices, encryptionReady, projectAction } from '../_shared/automation.ts';
import { handle, type ApiDeps } from '../_shared/muse/api.ts';
import { envFrom, resolveOwner } from '../_shared/muse/auth.ts';

const svc: ApiDeps['svc'] = {
  projectAction: (db, userId, projectId, capability, input, confirmed) => projectAction(db, userId, projectId, capability, input, confirmed),
  async runAutomation(db, userId, req) {
    const r = await createServerServices(db, userId).runAutomation({ automationId: req.automationId, input: req.input, source: 'ai', idempotencyKey: req.idempotencyKey });
    return { ok: r.ok, run: r.run as unknown as Record<string, unknown> | undefined, message: r.message };
  },
};

const env = envFrom((k) => Deno.env.get(k));
const db = adminClient();

// Rota pública: o resultado fica em cache para não virar carga no banco.
let health: { at: number; value: Promise<boolean> } | null = null;
const ready = () => {
  if (!health || Date.now() - health.at > 30_000) {
    health = { at: Date.now(), value: Promise.all([encryptionReady(), resolveOwner(db, env.allowedUserId ?? undefined)]).then(([enc, owner]) => enc && Boolean(owner)) };
  }
  return health.value;
};

Deno.serve((req) => handle(req, { db, env, svc, log, ready }));
