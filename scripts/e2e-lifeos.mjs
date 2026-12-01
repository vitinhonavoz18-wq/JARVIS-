// Teste ponta a ponta do JARVIS 3.0 (Modo Local): node scripts/e2e-lifeos.mjs
// Requer o app servido em http://localhost:4173 (npm run build && npx vite preview).
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = process.env.E2E_URL ?? 'http://localhost:4173';
const SHOTS = process.env.E2E_SHOTS ?? '';
const results = [];
const check = (name, ok, extra = '') => { results.push({ name, ok }); console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ` — ${extra}` : ''}`); };
const safe = async (name, fn) => { try { check(name, await fn()); } catch (e) { check(name, false, String(e).split('\n')[0]); } };

const browser = await chromium.launch({ executablePath: process.env.E2E_CHROMIUM_PATH });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'pt-BR', timezoneId: 'America/Bahia' });
await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
const page = await ctx.newPage();
await page.clock.setFixedTime(new Date('2026-12-01T13:00:00Z'));
page.on('dialog', (d) => d.accept());
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && !/favicon|fonts\.g/.test(m.text()) && errors.push(m.text()));

// Dados antigos (2.0) existentes antes da atualização continuam abrindo.
await page.goto(BASE);
await page.evaluate(() => {
  localStorage.setItem('jarvis:v1:notes', JSON.stringify([{ id: '11111111-1111-4111-8111-111111111111', user_id: '00000000-0000-4000-8000-000000000001', title: 'Nota antiga da versão 2.0', content: '<p>Ideia antiga sobre a TG Baterias</p>', content_text: 'Ideia antiga sobre a TG Baterias', folder: null, tags: [], pinned: false, favorite: false, project_id: null, deleted_at: null, source: 'manual', created_at: '2026-11-01T12:00:00.000Z', updated_at: '2026-11-01T12:00:00.000Z' }]));
});
await page.goto(`${BASE}/notas`);
await safe('Nota da versão anterior (sem campos novos) continua visível', () => page.getByText('Nota antiga da versão 2.0').first().waitFor({ timeout: 8000 }).then(() => true));

// ---------------------------------------------------------------- Minha Vida
await page.goto(`${BASE}/vida`);
await page.getByRole('heading', { name: 'Minha Vida' }).waitFor();
await page.getByRole('button', { name: /Começar avaliação/ }).click();
await safe('Roda da vida cria as 10 áreas padrão', () => page.getByText('Propósito e objetivos').first().waitFor().then(() => true));
const slider = page.getByRole('slider', { name: 'Atual — Financeiro' });
await slider.focus();
for (let i = 0; i < 3; i++) await slider.press('ArrowLeft');
await page.waitForTimeout(300);
await safe('Autoavaliação é salva (Financeiro = 2)', async () => (await page.locator('label', { has: slider }).innerText()).includes('2'));
await safe('Gráfico radar desenhado', () => page.getByRole('img', { name: /Roda da vida/ }).isVisible());

// Orçamento do exemplo: renda 2.000 e comprometimento 2.050
async function budget(kind, name, value) {
  await page.getByLabel('Tipo de lançamento').selectOption(kind);
  await page.getByLabel('Descrição').fill(name);
  await page.getByLabel('Valor', { exact: true }).fill(value);
  await page.getByRole('button', { name: 'Adicionar' }).last().click();
  await page.waitForTimeout(150);
}
await budget('income', 'Renda mensal', '2000');
await budget('expense', 'Aluguel', '500');
await budget('expense', 'Moto', '300');
await budget('expense', 'Alimentação', '700');
await budget('investment', 'Investimentos', '500');
await budget('expense', 'Lazer', '50');
await safe('Orçamento identifica comprometimento de R$ 2.050', () => page.getByText(/R\$\s?2\.050,00/).first().isVisible());
await safe('Orçamento identifica déficit projetado de R$ 50', () => page.getByText(/Déficit projetado de R\$\s?50,00/).first().isVisible());

// Vida atual × desejada
await page.getByPlaceholder('Ex.: Renda mensal').fill('Renda mensal');
await page.getByPlaceholder('R$, clientes, horas…').fill('R$');
await page.getByPlaceholder('5000').fill('5000');
await page.getByPlaceholder('20000').fill('20000');
await page.locator('#metas input[type="date"]').fill('2027-12-01');
await page.getByRole('button', { name: 'Criar meta' }).click();
await safe('Meta mostra a diferença e o ritmo necessário', () => page.getByText(/ritmo necessário de/).first().waitFor({ timeout: 5000 }).then(() => true));
await page.getByRole('button', { name: /Plano/ }).first().click();
await safe('Plano divide a meta em 12 marcos mensais', () => page.getByText(/12 marco\(s\)/).first().waitFor({ timeout: 8000 }).then(() => true));
await safe('Life Score calcula com metodologia visível', async () => { await page.getByRole('button', { name: /Como é calculado/ }).click(); return page.getByText(/não o seu valor como pessoa/).isVisible(); });
if (SHOTS) await page.screenshot({ path: `${SHOTS}/30-minha-vida.png`, fullPage: true });

// ---------------------------------------------------------------- Empresas e decisões
await page.goto(`${BASE}/cerebro/empresas`);
await page.getByLabel('Nome da nova empresa').fill('FlyDelivery');
await page.getByRole('button', { name: /Cadastrar empresa/ }).click();
await safe('Empresa criada abre sua central com situação atual', () => page.getByText('Situação atual').waitFor().then(() => true));
await page.goto(`${BASE}/cerebro/decisoes?novo=1`);
await page.getByPlaceholder('Ex.: Comissão dos afiliados do FlyDelivery').fill('Comissão dos afiliados');
await page.getByPlaceholder('Ex.: 25% recorrente').fill('25% recorrente');
await page.getByRole('dialog').getByRole('combobox').first().selectOption({ label: 'FlyDelivery' });
await page.getByRole('dialog').getByRole('button', { name: 'Salvar' }).click();
await safe('Decisão registrada no diário com a empresa', () => page.getByText('Comissão dos afiliados').first().isVisible());

// ---------------------------------------------------------------- Captura inteligente
await page.goto(`${BASE}/cerebro`);
await page.getByRole('button', { name: 'Criar novo item' }).click();
await page.getByRole('menuitem', { name: /Captura livre/ }).click();
await page.getByRole('dialog').getByRole('button', { name: 'Meu Cérebro' }).click();
await page.getByLabel('Texto da captura').fill('Contrato com a FlyDelivery assinado. Vencimento em 10/12/2027.');
await page.getByRole('button', { name: /Registrar/ }).click();
await safe('Captura vira Documento ligado à FlyDelivery automaticamente', () => page.getByText(/Guardado como Documento · FlyDelivery/).waitFor({ timeout: 5000 }).then(() => true));
await page.waitForTimeout(1800);
await page.getByRole('button', { name: 'Criar novo item' }).click();
await page.getByRole('menuitem', { name: /Captura livre/ }).click();
await page.getByRole('dialog').getByRole('button', { name: 'Meu Cérebro' }).click();
await page.getByLabel('Texto da captura').fill('senha do painel: Banana#2026');
await page.getByRole('button', { name: /Registrar/ }).click();
await safe('Captura recusa guardar senha em nota comum', () => page.getByText(/Isso parece uma senha, token ou chave/).waitFor({ timeout: 5000 }).then(() => true));
await page.keyboard.press('Escape');

// ---------------------------------------------------------------- Busca universal
await page.goto(`${BASE}/cerebro`);
await page.getByLabel('Busca universal no Meu Cérebro').fill('Encontre o contrato da FlyDelivery');
await safe('Busca encontra o contrato e cita a empresa', () => page.getByText(/Encontrei \d+ resultado/).waitFor({ timeout: 5000 }).then(() => page.getByRole('link', { name: /Contrato com a FlyDelivery/ }).first().isVisible()));
await page.getByLabel('Busca universal no Meu Cérebro').fill('afiliados comissão');
await safe('Busca encontra a decisão por palavras parecidas', () => page.getByRole('link', { name: /Comissão dos afiliados/ }).first().waitFor({ timeout: 5000 }).then(() => true));
await page.getByLabel('Busca universal no Meu Cérebro').fill('criptomoedas lunares');
await safe('Busca sem resultado diz que não encontrou (não inventa)', () => page.getByText(/Não encontrei nada/).waitFor({ timeout: 5000 }).then(() => true));
if (SHOTS) await page.screenshot({ path: `${SHOTS}/31-meu-cerebro.png`, fullPage: true });

// ---------------------------------------------------------------- Guardian + Cofre
await page.goto(`${BASE}/notas?novo=1`);
await page.getByLabel('Título da nota').fill('Acessos do servidor');
const editor = page.locator('.ProseMirror');
await editor.click();
await editor.type('token: sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX1234');
await safe('Nota com credencial mostra alerta de segurança', () => page.getByText(/parece conter senha, token ou chave/).waitFor({ timeout: 5000 }).then(() => true));
await page.waitForTimeout(1200);
await page.goto(`${BASE}/cerebro/cofre`);
await page.getByLabel('Senha mestra', { exact: true }).fill('minha frase secreta do cofre');
await page.getByLabel('Repita a senha mestra').fill('minha frase secreta do cofre');
await page.getByRole('checkbox').check();
await page.getByRole('button', { name: /Criar Cofre/ }).click();
await safe('Cofre criado e aberto', () => page.getByText(/Credenciais expostas em notas/).waitFor({ timeout: 15000 }).then(() => true));
await safe('Prévia da credencial exposta aparece mascarada', async () => !(await page.content()).includes('ABCDEFGHIJKLMNOP'));
await page.getByRole('button', { name: /Mover para o Cofre/ }).first().click();
await safe('Credencial movida para o Cofre com recomendação de troca', () => page.getByText('trocar chave').first().waitFor({ timeout: 8000 }).then(() => true));
await safe('Banco local guarda só texto cifrado', () => page.evaluate(() => { const raw = localStorage.getItem('jarvis:v1:vault_items') ?? ''; return raw.length > 0 && !raw.includes('ABCDEFGHIJKLMNOP'); }));
await safe('Nota original não contém mais a credencial', () => page.evaluate(() => !(localStorage.getItem('jarvis:v1:notes') ?? '').includes('ABCDEFGHIJKLMNOP')));
await page.getByRole('button', { name: /^Mostrar / }).first().click();
await safe('Item decifrado com a senha mestra ao tocar em mostrar', () => page.getByText('sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX1234').waitFor({ timeout: 8000 }).then(() => true));
await safe('Histórico de acesso registra a visualização', () => page.getByText(/Item visualizado/).first().waitFor({ timeout: 5000 }).then(() => true));
if (SHOTS) await page.screenshot({ path: `${SHOTS}/32-cofre.png`, fullPage: true });
await page.getByRole('button', { name: 'Bloquear' }).click();
await page.getByLabel('Senha mestra').fill('senha errada qualquer');
await page.getByRole('button', { name: /Abrir Cofre/ }).click();
await safe('Senha errada não abre o Cofre', () => page.getByText('Senha mestra incorreta.').waitFor({ timeout: 15000 }).then(() => true));
await page.getByLabel('Senha mestra').fill('minha frase secreta do cofre');
await page.getByRole('button', { name: /Abrir Cofre/ }).click();
await safe('Senha certa reabre o Cofre', () => page.getByText(/Itens protegidos/).waitFor({ timeout: 15000 }).then(() => true));

// ---------------------------------------------------------------- Mapa neural
await page.goto(`${BASE}/cerebro/mapa`);
await safe('Mapa neural desenha registros reais', () => page.getByRole('img', { name: /Mapa neural com \d+ registros/ }).waitFor({ timeout: 8000 }).then(() => true));
await page.getByRole('button', { name: 'Empresa: FlyDelivery' }).evaluate((el) => el.click());
await safe('Selecionar a empresa mostra decisões e documentos ligados', () => page.getByText(/Conexões \(\d+\)/).waitFor().then(async () => (await page.locator('aside, .grid').getByText('Comissão dos afiliados').count()) > 0));
await page.waitForTimeout(1500);
if (SHOTS) await page.screenshot({ path: `${SHOTS}/33-mapa-neural.png` });

// ---------------------------------------------------------------- Início
await page.goto(BASE);
await safe('Início mostra “O que fazer agora”', () => page.getByText('O que fazer agora').first().waitFor().then(() => true));
await safe('Radar de atenção aponta o déficit do orçamento com a origem', () => page.getByText(/déficit projetado/i).first().waitFor({ timeout: 6000 }).then(() => page.getByText('Origem: Finanças').isVisible()));
if (SHOTS) await page.screenshot({ path: `${SHOTS}/34-inicio.png` });

// ---------------------------------------------------------------- Mobile
const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'pt-BR', timezoneId: 'America/Bahia' });
const m = await mctx.newPage();
m.on('pageerror', (e) => errors.push(e.message));
await m.goto(BASE);
await m.waitForSelector('text=Franklin');
const nav = m.getByRole('navigation', { name: 'Navegação' });
await safe('Mobile — navegação: Início, Minha Vida, JARVIS, Cérebro, Mais', async () => {
  const t = await nav.innerText();
  return ['Início', 'Minha Vida', 'JARVIS', 'Cérebro', 'Mais'].every((x) => t.includes(x));
});
await nav.getByText('Mais').click();
await safe('Mobile — “Mais” organiza Financeiro/Empresas/Agenda/Tarefas/Projetos', () => m.locator('main').getByText('Central Executiva').waitFor().then(() => m.locator('main').getByText('Hábitos e rotinas').isVisible()));
for (const path of ['/vida', '/cerebro', '/cerebro/mapa', '/cerebro/cofre', '/cerebro/empresas', '/mais']) {
  await m.goto(BASE + path);
  await m.waitForTimeout(700);
  const overflow = await m.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  check(`Mobile — ${path} sem rolagem horizontal`, !overflow);
}
await m.goto(`${BASE}/vida`);
await m.waitForTimeout(500);
if (SHOTS) await m.screenshot({ path: `${SHOTS}/35-mobile-vida.png` });

check('Sem erros de JavaScript no console', errors.length === 0, errors.slice(0, 3).join(' | '));
await browser.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} verificações do JARVIS 3.0 passaram`);
process.exit(failed ? 1 : 0);
