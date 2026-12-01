import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Lock, Unlock, ShieldCheck, ShieldAlert, Eye, EyeOff, Copy, Trash2, Plus, KeyRound, History, AlertTriangle, RefreshCw } from 'lucide-react';
import type { Note, VaultAccessLog, VaultItem } from '@/core/types.ts';
import { useApp, useRows } from '@/lib/app.tsx';
import { useJarvis } from '@/lib/jarvis.tsx';
import { createVault, decrypt, encrypt, passphraseIssues, unlockVault } from '@/core/brain/vaultCrypto.ts';
import { findSecrets } from '@/core/brain/secrets.ts';
import { supabase } from '@/lib/supabase.ts';
import { Badge, Button, Card, CardHeader, EmptyState, Field, Input, PageHeader, Select, Spinner, Textarea } from '@/components/ui/index.tsx';
import { cn } from '@/lib/cn.ts';

/* A chave existe só na memória desta aba: some ao bloquear, recarregar ou ficar inativo. */
const AUTO_LOCK_MS = 5 * 60_000;
let sessionKey: CryptoKey | null = null;
let lastActivity = 0;
const listeners = new Set<() => void>();
const setKey = (k: CryptoKey | null) => { sessionKey = k; lastActivity = Date.now(); listeners.forEach((l) => l()); };
const useVaultKey = () => useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => sessionKey);

const KIND: Record<VaultItem['kind'], string> = { api_token: 'Token de API', password: 'Senha', recovery_code: 'Código de recuperação', document: 'Documento privado', confidential: 'Informação confidencial', other: 'Outro' };

export default function Vault() {
  const app = useApp();
  const keys = useRows('vault_keys', { limit: 1 });
  const key = useVaultKey();
  const log = useCallback((action: VaultAccessLog['action'], item_id: string | null = null) => app.repo.table('vault_access_log').insert({ action, item_id }).catch(() => {}), [app.repo]);

  // Bloqueio automático por inatividade e ao sair da aba por mais de 1 minuto.
  useEffect(() => {
    if (!key) return;
    const touch = () => { lastActivity = Date.now(); };
    let hiddenAt = 0;
    const vis = () => { if (document.hidden) hiddenAt = Date.now(); else if (hiddenAt && Date.now() - hiddenAt > 60_000) { setKey(null); void log('lock'); } };
    const id = window.setInterval(() => { if (Date.now() - lastActivity > AUTO_LOCK_MS) { setKey(null); void log('lock'); } }, 10_000);
    ['pointerdown', 'keydown'].forEach((e) => window.addEventListener(e, touch));
    document.addEventListener('visibilitychange', vis);
    return () => { window.clearInterval(id); ['pointerdown', 'keydown'].forEach((e) => window.removeEventListener(e, touch)); document.removeEventListener('visibilitychange', vis); };
  }, [key, log]);

  const rec = keys.data?.[0];
  return (
    <div className="space-y-5">
      <PageHeader
        title="Cofre"
        subtitle="Tokens, senhas e informações confidenciais cifrados no seu aparelho. O servidor, a IA, as automações e as notificações nunca veem o conteúdo."
        actions={key ? <Button variant="outline" onClick={() => { setKey(null); void log('lock'); }}><Lock className="h-4 w-4" /> Bloquear</Button> : undefined}
      />
      {keys.isLoading ? <Spinner /> : !rec ? <Setup onDone={(k) => { setKey(k); void log('setup'); }} /> : !key ? <UnlockForm rec={rec} log={log} /> : <Opened k={key} log={log} />}
      <SecurityNotes />
    </div>
  );
}

function Setup({ onDone }: { onDone: (k: CryptoKey) => void }) {
  const app = useApp();
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [busy, setBusy] = useState(false);
  const [ack, setAck] = useState(false);
  const issues = p1 ? passphraseIssues(p1) : [];
  const create = async () => {
    setBusy(true);
    try {
      const { key, record } = await createVault(p1);
      await app.repo.table('vault_keys').insert(record);
      onDone(key);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="mx-auto max-w-lg p-6">
      <div className="mb-4 flex items-center gap-3"><KeyRound className="h-6 w-6 text-cyan" /><h2 className="font-display text-lg font-semibold">Criar o Cofre</h2></div>
      <p className="mb-4 text-sm text-muted">Escolha uma <strong className="text-ink">senha mestra</strong> diferente das outras. Ela nunca sai deste aparelho e não é guardada em lugar nenhum.</p>
      <div className="space-y-3">
        <Field label="Senha mestra"><Input type="password" autoComplete="new-password" value={p1} onChange={(e) => setP1(e.target.value)} /></Field>
        {issues.length > 0 && <ul className="text-xs text-warn">{issues.map((i) => <li key={i}>• {i}</li>)}</ul>}
        <Field label="Repita a senha mestra"><Input type="password" autoComplete="new-password" value={p2} onChange={(e) => setP2(e.target.value)} /></Field>
        <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} className="mt-1 accent-cyan" /> Entendo que, se eu esquecer a senha mestra, ninguém — nem o JARVIS — consegue recuperar o conteúdo do Cofre.</label>
        <Button className="w-full" onClick={create} loading={busy} disabled={!ack || p1.length < 12 || p1 !== p2}><ShieldCheck className="h-4 w-4" /> Criar Cofre</Button>
        {p2 && p1 !== p2 && <p className="text-xs text-danger">As senhas não conferem.</p>}
      </div>
    </Card>
  );
}

let failures = 0;
let blockedUntil = 0;

function UnlockForm({ rec, log }: { rec: { salt: string; kdf_iterations: number; verifier_iv: string; verifier_ct: string }; log: (a: VaultAccessLog['action']) => Promise<unknown> }) {
  const [p, setP] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const open = async () => {
    if (Date.now() < blockedUntil) return setErr(`Muitas tentativas. Aguarde ${Math.ceil((blockedUntil - Date.now()) / 1000)}s.`);
    setBusy(true);
    setErr('');
    try {
      const k = await unlockVault(p, rec);
      if (!k) {
        failures++;
        if (failures >= 5) blockedUntil = Date.now() + 30_000 * (failures - 4);
        setErr('Senha mestra incorreta.');
        void log('unlock_failed');
        return;
      }
      failures = 0;
      setP('');
      setKey(k);
      void log('unlock');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="mx-auto max-w-md p-6 text-center">
      <Lock className="mx-auto h-10 w-10 text-cyan drop-shadow-[0_0_12px_rgb(0_217_255/0.6)]" />
      <h2 className="mt-3 font-display text-lg font-semibold">Cofre bloqueado</h2>
      <p className="mb-4 text-sm text-muted">Digite a senha mestra para abrir. Ele bloqueia sozinho após 5 minutos sem uso.</p>
      <form onSubmit={(e) => { e.preventDefault(); void open(); }} className="space-y-3">
        <Input type="password" autoComplete="current-password" value={p} onChange={(e) => setP(e.target.value)} aria-label="Senha mestra" autoFocus />
        {err && <p className="text-sm text-danger" role="alert">{err}</p>}
        <Button type="submit" className="w-full" loading={busy} disabled={!p}><Unlock className="h-4 w-4" /> Abrir Cofre</Button>
      </form>
    </Card>
  );
}

function Opened({ k, log }: { k: CryptoKey; log: (a: VaultAccessLog['action'], id?: string | null) => Promise<unknown> }) {
  const app = useApp();
  const { toast } = useJarvis();
  const items = useRows('vault_items', { order: [{ field: 'label', asc: true }] });
  const companies = useRows('companies', { order: [{ field: 'name', asc: true }] });
  const history = useRows('vault_access_log', { order: [{ field: 'created_at', asc: false }], limit: 20 });
  const notes = useRows('notes', { isNull: ['deleted_at'] });
  const [form, setForm] = useState({ label: '', kind: 'api_token' as VaultItem['kind'], service: '', value: '', company_id: '' });
  const [shown, setShown] = useState<Record<string, string>>({});
  const timers = useRef<Record<string, number>>({});
  const [params] = useSearchParams();
  const focusNote = params.get('nota');

  const add = async () => {
    if (!form.label.trim() || !form.value) return;
    const box = await encrypt(k, form.value);
    const row = await app.repo.table('vault_items').insert({ label: form.label.trim(), kind: form.kind, service: form.service.trim() || null, company_id: form.company_id || null, ...box });
    void log('create', row.id);
    setForm({ ...form, label: '', service: '', value: '' });
  };
  const reveal = async (it: VaultItem) => {
    if (shown[it.id]) return setShown(({ [it.id]: _, ...rest }) => rest);
    try {
      const v = await decrypt(k, it.iv, it.ciphertext);
      setShown((s) => ({ ...s, [it.id]: v }));
      void log('view', it.id);
      void app.repo.table('vault_items').update(it.id, { last_accessed_at: new Date().toISOString() });
      window.clearTimeout(timers.current[it.id]);
      timers.current[it.id] = window.setTimeout(() => setShown(({ [it.id]: _, ...rest }) => rest), 20_000);
    } catch {
      toast({ title: 'Não foi possível decifrar este item', tone: 'error' });
    }
  };
  const copy = async (it: VaultItem) => {
    const v = await decrypt(k, it.iv, it.ciphertext);
    await navigator.clipboard.writeText(v);
    void log('copy', it.id);
    toast({ title: 'Copiado', body: 'Cole onde precisar. Por segurança, copie outra coisa depois para limpar a área de transferência.', tone: 'success' });
  };
  useEffect(() => () => Object.values(timers.current).forEach((t) => window.clearTimeout(t)), []);

  // Notas antigas com credenciais
  const exposed = (notes.data ?? []).map((n) => ({ note: n, found: findSecrets(`${n.title}\n${n.content_text}`) })).filter((x) => x.found.length);
  const ordered = focusNote ? [...exposed].sort((a) => (a.note.id === focusNote ? -1 : 1)) : exposed;

  const migrate = async (n: Note) => {
    const found = findSecrets(`${n.title}\n${n.content_text}`);
    const text = `${n.title}\n${n.content_text}`;
    if (!window.confirm(`Mover ${found.length} credencial(is) de “${n.title || 'Sem título'}” para o Cofre?\n\nA nota continuará existindo, com as credenciais substituídas por “[guardado no Cofre]”.${app.mode === 'cloud' ? '\nO histórico de versões desta nota (que contém as credenciais) também será apagado.' : ''}`)) return;
    let content = n.content;
    let contentText = n.content_text;
    let title = n.title;
    for (const [i, f] of found.entries()) {
      const value = text.slice(f.start, f.end);
      const box = await encrypt(k, value);
      const row = await app.repo.table('vault_items').insert({ label: `${(n.title || 'Nota').slice(0, 80)} — ${f.label}${found.length > 1 ? ` ${i + 1}` : ''}`, kind: f.type === 'labeled' ? 'password' : 'api_token', service: null, company_id: n.company_id ?? null, rotate_recommended: true, ...box });
      void log('migrate_from_note', row.id);
      const esc = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      content = content.split(value).join('[guardado no Cofre]').split(esc).join('[guardado no Cofre]');
      contentText = contentText.split(value).join('[guardado no Cofre]');
      title = title.split(value).join('[guardado no Cofre]');
    }
    await app.repo.table('notes').update(n.id, { title, content, content_text: contentText, has_secret: false });
    if (app.mode === 'cloud' && supabase) await supabase.from('note_versions').delete().eq('note_id', n.id).eq('user_id', app.repo.userId);
    toast({ title: 'Credenciais protegidas', body: 'Recomendo trocar essas chaves no serviço de origem: elas ficaram legíveis em notas comuns.', tone: 'success' });
  };

  return (
    <>
      {exposed.length > 0 && (
        <Card className="border-danger/40">
          <CardHeader title={`Credenciais expostas em notas (${exposed.length})`} icon={<ShieldAlert className="h-4 w-4 text-danger" />} subtitle="Encontradas pelo Guardian. As prévias abaixo estão mascaradas." />
          <ul className="space-y-2 px-5 pb-5">
            {ordered.map(({ note, found }) => (
              <li key={note.id} className={cn('flex flex-wrap items-center gap-2 rounded-xl border border-line p-3', note.id === focusNote && 'border-cyan/50')}>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{note.title || 'Sem título'}</p>
                  <p className="text-xs text-muted">{found.map((f) => `${f.label}: ${f.masked}`).join(' · ')}</p>
                </div>
                <Button size="sm" onClick={() => migrate(note)}><Lock className="h-4 w-4" /> Mover para o Cofre</Button>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card>
        <CardHeader title={`Itens protegidos (${items.data?.length ?? 0})`} icon={<ShieldCheck className="h-4 w-4" />} />
        <div className="px-5 pb-5">
          {items.isLoading ? <Spinner /> : items.data?.length ? (
            <ul className="space-y-2">
              {items.data.map((it) => (
                <li key={it.id} className="rounded-xl border border-line p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <KeyRound className="h-4 w-4 text-cyan" />
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">{it.label}</span>
                    <Badge>{KIND[it.kind]}</Badge>
                    {it.rotate_recommended && <Badge tone="warn"><RefreshCw className="mr-1 h-3 w-3" />trocar chave</Badge>}
                  </div>
                  <div className="mt-2 flex items-center gap-2">
                    <code className="min-w-0 flex-1 truncate rounded-lg bg-void/70 px-2 py-1.5 font-mono text-xs">{shown[it.id] ?? '••••••••••••••••'}</code>
                    <Button size="icon" variant="ghost" onClick={() => reveal(it)} aria-label={shown[it.id] ? `Ocultar ${it.label}` : `Mostrar ${it.label}`}>{shown[it.id] ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}</Button>
                    <Button size="icon" variant="ghost" onClick={() => copy(it)} aria-label={`Copiar ${it.label}`}><Copy className="h-4 w-4" /></Button>
                    {it.rotate_recommended && <Button size="icon" variant="ghost" onClick={() => app.repo.table('vault_items').update(it.id, { rotate_recommended: false })} aria-label="Marcar como já trocada" title="Já troquei esta chave"><ShieldCheck className="h-4 w-4" /></Button>}
                    <Button size="icon" variant="ghost" onClick={async () => { if (window.confirm(`Excluir “${it.label}” do Cofre? Não há como desfazer.`)) { await app.repo.table('vault_items').remove(it.id); void log('delete', it.id); } }} aria-label={`Excluir ${it.label}`}><Trash2 className="h-4 w-4" /></Button>
                  </div>
                </li>
              ))}
            </ul>
          ) : <EmptyState icon={<Lock className="h-5 w-5" />} title="Cofre vazio" text="Adicione tokens de API, senhas e códigos de recuperação abaixo." />}

          <div className="mt-4 grid gap-3 rounded-xl border border-dashed border-line p-4 sm:grid-cols-2">
            <Field label="Nome"><Input value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} placeholder="Ex.: Token OpenAI produção" /></Field>
            <Field label="Tipo"><Select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as VaultItem['kind'] })}>{Object.entries(KIND).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
            <Field label="Serviço (opcional)"><Input value={form.service} onChange={(e) => setForm({ ...form, service: e.target.value })} placeholder="openai.com" /></Field>
            <Field label="Empresa (opcional)"><Select value={form.company_id} onChange={(e) => setForm({ ...form, company_id: e.target.value })}><option value="">—</option>{(companies.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select></Field>
            <div className="sm:col-span-2"><Field label="Conteúdo secreto"><Textarea rows={2} value={form.value} onChange={(e) => setForm({ ...form, value: e.target.value })} autoComplete="off" spellCheck={false} className="font-mono" /></Field></div>
            <div className="sm:col-span-2 flex justify-end"><Button onClick={add} disabled={!form.label.trim() || !form.value}><Plus className="h-4 w-4" /> Guardar cifrado</Button></div>
          </div>
        </div>
      </Card>

      <Card>
        <CardHeader title="Histórico de acesso" icon={<History className="h-4 w-4" />} subtitle="Registro somente de inclusão — não pode ser alterado nem apagado pelo app" />
        <ul className="px-5 pb-5 text-xs">
          {(history.data ?? []).map((h) => {
            const it = items.data?.find((i) => i.id === h.item_id);
            return <li key={h.id} className="flex justify-between gap-2 border-b border-line py-1.5 last:border-0"><span>{ACTION[h.action]}{it ? ` — ${it.label}` : ''}</span><span className="text-muted">{new Date(h.created_at).toLocaleString('pt-BR')}</span></li>;
          })}
        </ul>
      </Card>
    </>
  );
}

const ACTION: Record<VaultAccessLog['action'], string> = { setup: 'Cofre criado', unlock: 'Cofre aberto', unlock_failed: '⚠ Tentativa de abertura com senha errada', lock: 'Cofre bloqueado', view: 'Item visualizado', copy: 'Item copiado', create: 'Item adicionado', update: 'Item alterado', delete: 'Item excluído', migrate_from_note: 'Credencial movida de uma nota' };

function SecurityNotes() {
  return (
    <details className="rounded-2xl border border-line p-4 text-sm text-muted">
      <summary className="flex cursor-pointer items-center gap-2 text-ink"><AlertTriangle className="h-4 w-4 text-warn" /> Como o Cofre protege seus dados</summary>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        <li>Criptografia AES-256-GCM com chave derivada da senha mestra (PBKDF2-SHA256, 600 mil iterações), feita no aparelho.</li>
        <li>O banco guarda só texto cifrado. Cada usuário só acessa o próprio cofre (regras de segurança no banco testadas).</li>
        <li>Itens do Cofre nunca entram na busca, no Mapa Neural, na IA, nas automações ou nas notificações.</li>
        <li>Bloqueio automático após 5 minutos sem uso ou ao sair do app por mais de 1 minuto; espera crescente após 5 senhas erradas.</li>
        <li>Desbloqueio por biometria ainda não está disponível nesta versão (depende do app nativo).</li>
      </ul>
    </details>
  );
}
