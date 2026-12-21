import { useCallback, useEffect, useState } from 'react';
import { Bot, Check, Copy, KeyRound, ShieldCheck, Undo2, X } from 'lucide-react';
import { useApp } from '@/lib/app.tsx';
import { useJarvis } from '@/lib/jarvis.tsx';
import { supabase } from '@/lib/supabase.ts';
import { gateway } from '@/lib/integrationServices.ts';
import { MuseJobs } from '@/components/MuseJobs.tsx';
import { Badge, Button, Card, Field, Input, Select, Switch } from '@/components/ui/index.tsx';

interface KeyRow { id: string; name: string; token_prefix: string; scopes: string[]; expires_at: string | null; last_used_at: string | null; created_at: string; revoked_at: string | null }
interface Settings { webhook_url: string | null; webhook_enabled: boolean; confirm_mode: 'app' | 'relay'; notify_task_hours: number; notify_debt_days: number }
interface Confirmation { id: string; action: string; summary: string; status: string; expires_at: string }
interface AuditRow { id: string; action: string; summary: string; status: string; reversible: boolean; created_at: string; error: string | null }

const DEFAULTS: Settings = { webhook_url: null, webhook_enabled: false, confirm_mode: 'app', notify_task_hours: 24, notify_debt_days: 3 };
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '—');
const AUDIT_LABEL: Record<string, string> = { applied: 'Aplicada', pending: 'Resultado desconhecido', failed: 'Falhou', undone: 'Desfeita' };

/** Configurações → Muse: chave de acesso, aviso ao Muse (webhook), aprovações e histórico do que o Muse fez. */
export function MuseSettings() {
  const app = useApp();
  const { toast } = useJarvis();
  const [keys, setKeys] = useState<KeyRow[]>([]);
  const [settings, setSettings] = useState<Settings>(DEFAULTS);
  const [pending, setPending] = useState<Confirmation[]>([]);
  const [audit, setAudit] = useState<AuditRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState('Muse');
  const [days, setDays] = useState('90');
  const [canWrite, setCanWrite] = useState(true);
  const [created, setCreated] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [server, setServer] = useState<{ encryption_ready: boolean; cors_restricted: boolean } | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!supabase) return;
    // Erro de consulta nunca vira “lista vazia”: mostramos o erro.
    const [k, s, c, a] = await Promise.all([
      supabase.from('api_tokens').select('id,name,token_prefix,scopes,expires_at,last_used_at,created_at,revoked_at').eq('kind', 'muse').is('revoked_at', null).order('created_at', { ascending: false }),
      supabase.from('muse_settings').select('webhook_url,webhook_enabled,confirm_mode,notify_task_hours,notify_debt_days').maybeSingle(),
      supabase.from('muse_confirmations').select('id,action,summary,status,expires_at').eq('status', 'pending').gt('expires_at', new Date().toISOString()).order('created_at', { ascending: false }),
      supabase.from('muse_audit').select('id,action,summary,status,reversible,created_at,error').order('created_at', { ascending: false }).limit(20),
    ]);
    const err = k.error ?? s.error ?? c.error ?? a.error;
    if (err) {
      setLoadError(err.message);
      return;
    }
    setLoadError(null);
    setKeys((k.data ?? []) as KeyRow[]);
    setSettings({ ...DEFAULTS, ...(s.data as Partial<Settings> | null) });
    setPending((c.data ?? []) as Confirmation[]);
    setAudit((a.data ?? []) as AuditRow[]);
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 20_000); // aprovações pendentes aparecem sozinhas
    return () => clearInterval(t);
  }, [load]);

  useEffect(() => {
    if (!supabase) return;
    gateway<{ encryption_ready: boolean; cors_restricted: boolean }>({ action: 'muse_status' }).then(setServer, (e: unknown) => setServerError(e instanceof Error ? e.message : String(e)));
  }, []);

  if (app.mode === 'local' || !supabase) {
    return (
      <Card className="p-5">
        <div className="mb-2 flex items-center gap-3"><Bot className="h-5 w-5 text-cyan" /><h2 className="font-display text-lg font-semibold">Muse</h2></div>
        <p className="text-sm text-muted">A integração com o Muse roda no servidor e exige o Modo Nuvem (Supabase conectado). Veja <code>docs/INTEGRACAO-MUSE.md</code>.</p>
      </Card>
    );
  }

  const run = async (fn: () => Promise<void>, fail: string) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast({ title: fail, body: e instanceof Error ? e.message : String(e), tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const createKey = () => run(async () => {
    const r = await gateway<{ key: string }>({ action: 'muse_key_create', name: name.trim() || 'Muse', scopes: canWrite ? ['jarvis:read', 'jarvis:write'] : ['jarvis:read'], days: Number(days) });
    setCreated(r.key);
    setCopied(false);
    await load();
  }, 'Não foi possível criar a chave');

  const revoke = (k: KeyRow) => run(async () => {
    if (!window.confirm(`Revogar a chave “${k.name}”? O Muse perde o acesso imediatamente.`)) return;
    await gateway({ action: 'muse_key_revoke', id: k.id });
    await load();
  }, 'Não foi possível revogar');

  const save = (patch: Partial<Settings>) => run(async () => {
    await gateway({ action: 'muse_settings_save', ...patch });
    setSettings((s) => ({ ...s, ...patch }));
    toast({ title: 'Configuração salva', tone: 'success' });
  }, 'Não foi possível salvar');

  const testWebhook = () => run(async () => {
    const r = await gateway<{ delivery: { status: string; last_error: string | null; last_http_status: number | null } }>({ action: 'muse_webhook_test' });
    const d = r.delivery;
    toast(d.status === 'sent'
      ? { title: 'O Muse recebeu o aviso de teste', tone: 'success' }
      : { title: `Aviso de teste não entregue (${d.status})`, body: d.last_error ?? `HTTP ${d.last_http_status ?? '—'}. Novas tentativas ocorrem automaticamente.`, tone: 'error' });
  }, 'Não foi possível testar');

  const decide = (c: Confirmation, status: 'approved' | 'rejected') => run(async () => {
    const { error } = await supabase!.from('muse_confirmations').update({ status }).eq('id', c.id).eq('status', 'pending');
    if (error) throw new Error(error.message);
    await load();
  }, 'Não foi possível registrar a decisão');

  const undo = (a: AuditRow) => run(async () => {
    if (!window.confirm(`Desfazer: ${a.summary}?`)) return;
    const r = await gateway<{ undone: string }>({ action: 'muse_undo', audit_id: a.id });
    toast({ title: 'Ação desfeita', body: r.undone, tone: 'success' });
    await load();
  }, 'Não foi possível desfazer');

  return (
    <Card className="space-y-5 p-5">
      <div className="flex items-center gap-3"><Bot className="h-5 w-5 text-cyan" /><h2 className="font-display text-lg font-semibold">Muse (assistente pessoal)</h2></div>
      <p className="text-sm text-muted">O Muse consulta e alimenta o Jarvis por uma chave própria, só sua. A chave aparece <b>uma única vez</b>: cole-a direto no cofre seguro do Muse — nunca em chat, arquivo ou print. As chaves de outros serviços guardadas aqui <b>nunca</b> são entregues ao Muse; só o Jarvis as usa, por dentro.</p>
      {loadError && <p role="alert" className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger">Não foi possível carregar os dados do Muse: {loadError}. Os dados abaixo podem estar incompletos.</p>}

      {serverError && <p role="alert" className="text-sm text-danger">Não foi possível verificar o servidor: {serverError}</p>}
      {server && !server.encryption_ready && <p role="alert" className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger">Falta cadastrar a <code>INTEGRATIONS_ENCRYPTION_KEY</code> no Supabase (Edge Functions → Secrets). Até lá, não é possível gerar chaves.</p>}
      {server && !server.cors_restricted && <p className="text-xs text-warn">O servidor aceita chamadas de qualquer site. Cadastre <code>ALLOWED_ORIGIN</code> no Supabase para restringir ao domínio do app.</p>}

      {pending.length > 0 && (
        <section aria-label="Aprovações pendentes" className="space-y-2 rounded-xl border border-warn/40 bg-warn/5 p-3">
          <h3 className="flex items-center gap-2 text-sm font-semibold"><ShieldCheck className="h-4 w-4 text-warn" /> O Muse pediu sua aprovação</h3>
          {pending.map((c) => (
            <div key={c.id} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="min-w-0 flex-1">{c.summary} <span className="text-xs text-muted">(vale até {fmt(c.expires_at)})</span></span>
              <Button size="sm" disabled={busy} onClick={() => decide(c, 'approved')}><Check className="h-4 w-4" /> Aprovar</Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => decide(c, 'rejected')}><X className="h-4 w-4" /> Recusar</Button>
            </div>
          ))}
        </section>
      )}

      <section aria-label="Chaves do Muse" className="space-y-3">
        <h3 className="text-sm font-semibold">Chave de acesso</h3>
        {created && (
          <div className="rounded-xl border border-cyan/40 bg-cyan/5 p-3">
            <p className="mb-2 text-sm font-medium">Copie agora e cole no cofre seguro do Muse. Ela não será mostrada de novo.</p>
            <div className="flex gap-2">
              <code className="flex-1 overflow-x-auto whitespace-nowrap rounded-lg border border-line bg-void/60 px-3 py-2 font-mono text-xs scroll-thin">{created}</code>
              <Button variant="outline" size="icon" aria-label="Copiar chave" onClick={async () => { await navigator.clipboard.writeText(created); setCopied(true); }}>{copied ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}</Button>
            </div>
            <Button className="mt-2" size="sm" variant="outline" onClick={() => setCreated(null)}>Já colei no cofre — ocultar</Button>
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Nome"><Input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} /></Field>
          <Field label="Validade"><Select value={days} onChange={(e) => setDays(e.target.value)}><option value="30">30 dias</option><option value="90">90 dias</option><option value="180">180 dias</option><option value="365">365 dias</option></Select></Field>
          <Field label="Permissão"><Select value={canWrite ? 'rw' : 'r'} onChange={(e) => setCanWrite(e.target.value === 'rw')}><option value="rw">Ler e escrever</option><option value="r">Somente ler</option></Select></Field>
        </div>
        <Button loading={busy} disabled={!server?.encryption_ready} onClick={createKey}><KeyRound className="h-4 w-4" /> Gerar chave</Button>
        {keys.map((k) => (
          <div key={k.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm">
            <span className="font-medium">{k.name}</span>
            <code className="text-xs text-muted">{k.token_prefix}…</code>
            {k.scopes.map((s) => <Badge key={s} tone="cyan">{s.replace('jarvis:', '')}</Badge>)}
            <span className="text-xs text-muted">expira {fmt(k.expires_at)} · último uso {fmt(k.last_used_at)}</span>
            <Button className="ml-auto" size="sm" variant="outline" disabled={busy} onClick={() => revoke(k)}>Revogar</Button>
          </div>
        ))}
        {!keys.length && !loadError && <p className="text-xs text-muted">Nenhuma chave ativa. Gere uma para conectar o Muse.</p>}
      </section>

      <MuseJobs connected={keys.length > 0} />

      <section aria-label="Avisos ao Muse" className="space-y-3">
        <h3 className="text-sm font-semibold">Avisos do Jarvis para o Muse (webhook assinado)</h3>
        <p className="text-xs text-muted">Tarefa delegada, tarefa vencendo, dívida vencendo e alerta crítico. O envio é só para o endereço do <b>seu</b> Muse, assinado e com limite diário.</p>
        <Field label="Endereço do Muse (https)"><Input defaultValue={settings.webhook_url ?? ''} placeholder="https://…" onBlur={(e) => { const v = e.target.value.trim(); if (v !== (settings.webhook_url ?? '')) void save({ webhook_url: v || null }); }} /></Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Avisar tarefas que vencem em (horas)"><Input type="number" min={1} max={168} defaultValue={settings.notify_task_hours} onBlur={(e) => { const n = Number(e.target.value); if (n !== settings.notify_task_hours && n >= 1) void save({ notify_task_hours: n }); }} /></Field>
          <Field label="Avisar dívidas que vencem em (dias)"><Input type="number" min={0} max={60} defaultValue={settings.notify_debt_days} onBlur={(e) => { const n = Number(e.target.value); if (n !== settings.notify_debt_days && n >= 0) void save({ notify_debt_days: n }); }} /></Field>
        </div>
        <Switch checked={settings.webhook_enabled} label="Enviar avisos ao Muse" onCheckedChange={(v) => void save({ webhook_enabled: v })} />
        <Button variant="outline" size="sm" disabled={busy || !settings.webhook_url} onClick={testWebhook}>Testar conexão</Button>
      </section>

      <section aria-label="Aprovação de exclusões" className="space-y-2">
        <h3 className="text-sm font-semibold">Como aprovar exclusões e alterações em massa</h3>
        <Select value={settings.confirm_mode} onChange={(e) => void save({ confirm_mode: e.target.value as Settings['confirm_mode'] })} aria-label="Modo de aprovação">
          <option value="app">Só aqui no app (mais seguro)</option>
          <option value="relay">Também pelo Muse, quando eu confirmar na conversa</option>
        </Select>
      </section>

      <section aria-label="Histórico do Muse" className="space-y-2">
        <h3 className="text-sm font-semibold">O que o Muse fez (últimas 20)</h3>
        {audit.map((a) => (
          <div key={a.id} className="flex flex-wrap items-center gap-2 text-sm">
            <Badge tone={a.status === 'applied' ? 'success' : a.status === 'pending' ? 'warn' : a.status === 'failed' ? 'danger' : 'default'}>{AUDIT_LABEL[a.status] ?? a.status}</Badge>
            <span className="min-w-0 flex-1">{a.summary}</span>
            <span className="text-xs text-muted">{fmt(a.created_at)}</span>
            {a.reversible && a.status === 'applied' && <Button size="sm" variant="outline" disabled={busy} onClick={() => undo(a)}><Undo2 className="h-4 w-4" /> Desfazer</Button>}
          </div>
        ))}
        {!audit.length && !loadError && <p className="text-xs text-muted">O Muse ainda não fez nenhuma alteração.</p>}
      </section>
    </Card>
  );
}
