// Experiência no celular, voz e uso sem internet (Modo Local): node scripts/e2e-mobile.mjs
// Requer o app servido em http://localhost:4173 (npm run build && npx vite preview).
import { createRequire } from 'node:module';
const { chromium, devices } = createRequire(import.meta.url)('playwright');

const BASE = process.env.E2E_URL ?? 'http://localhost:4173';
const SHOTS = process.env.E2E_SHOTS ?? '';
const results = [];
const check = (name, ok, extra = '') => { results.push({ name, ok }); console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ` — ${extra}` : ''}`); };

const browser = await chromium.launch({ executablePath: process.env.E2E_CHROMIUM_PATH });
const errors = [];
/** Celular Android com relógio parado; cada cenário começa com o app vazio. */
async function phone({ now = '2026-11-23T15:00:00Z', init, serviceWorkers = 'block' } = {}) {
  const ctx = await browser.newContext({ ...devices['Pixel 7'], locale: 'pt-BR', timezoneId: 'America/Bahia', serviceWorkers });
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  await page.clock.setFixedTime(new Date(now));
  page.on('pageerror', (e) => errors.push(e.message));
  return { ctx, page };
}
const shot = (page, name) => SHOTS && page.screenshot({ path: `${SHOTS}/${name}.png` });

/** Reconhecimento de voz como o do Chrome Android: cada trecho “final” repete tudo o que já foi dito. */
function fakeAndroidSpeech() {
  window.micOpened = 0;
  navigator.mediaDevices.getUserMedia = async () => { window.micOpened++; throw new Error('microfone ocupado'); };
  window.SpeechRecognition = window.webkitSpeechRecognition = class {
    start() {
      const said = ['academia', 'academia amanhã', 'academia amanhã às 9'];
      const results = [];
      said.forEach((transcript, i) => setTimeout(() => {
        results.push(Object.assign([{ transcript, confidence: 0.9 }], { isFinal: true }));
        this.onresult?.({ resultIndex: i, results });
      }, 60 * (i + 1)));
      setTimeout(() => this.onend?.(), 300);
    }
    stop() { this.onend?.(); }
    abort() { this.onend?.(); }
  };
}

async function voz() {
  const { ctx, page } = await phone({ init: fakeAndroidSpeech });
  await page.goto(`${BASE}/conversar?voz=1`);
  await page.getByText(/Tarefa “Academia” criada para amanhã, às 9h/).first().waitFor({ timeout: 10000 });
  const messages = page.locator('[aria-live="polite"] p.whitespace-pre-line');
  check('Voz — a frase cumulativa do Android chega uma única vez', (await messages.first().innerText()) === 'academia amanhã às 9', await messages.first().innerText());
  check('Voz — o microfone não é aberto duas vezes no celular', (await page.evaluate(() => window.micOpened)) === 0);
  check('Voz — recarregar a página não liga o microfone sozinho', !page.url().includes('voz='));
  const input = page.getByLabel('Comando para o JARVIS');
  check('Conversa — abrir não sobe o teclado sozinho', !(await input.evaluate((el) => el === document.activeElement)));
  await input.fill('anote que o portão está quebrado');
  await input.press('Enter');
  await page.getByText(/Anotação “O portão está quebrado” salva/).waitFor({ timeout: 5000 });
  check('Conversa — o teclado continua aberto depois de enviar', await input.evaluate((el) => el === document.activeElement));
  check('Campos com letra de 16px ou mais (sem zoom no iPhone)', (await input.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))) >= 16);
  await ctx.close();
}

async function agenda() {
  const { ctx, page } = await phone();
  await page.goto(`${BASE}/agenda?novo=1`);
  const dialog = page.getByRole('dialog');
  const save = async () => {
    await dialog.getByRole('button', { name: 'Salvar' }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });
  };
  await dialog.getByLabel('Título').fill('Plantão');
  await dialog.getByLabel('Data').fill('2026-11-24');
  await dialog.getByLabel('Início').fill('22:00');
  await dialog.getByLabel('Término').fill('02:00');
  check('Agenda — aviso de término no dia seguinte', await dialog.getByText('Termina no dia seguinte.').isVisible());
  await save();
  await page.getByRole('tab', { name: 'Semana' }).click();
  await page.getByText('Plantão').first().waitFor({ timeout: 5000 });
  check('Agenda — compromisso que vira a noite aparece nos dois dias', (await page.getByRole('button', { name: /^(22h|até 2h)\s*Plantão/ }).count()) === 2);
  await page.getByRole('button', { name: /^22h\s*Plantão/ }).click();
  await dialog.getByLabel('Lembrete').selectOption('60');
  await save();
  const reminders = page.locator('li', { hasText: 'Plantão' });
  await reminders.first().waitFor({ timeout: 5000 });
  check('Agenda — trocar o lembrete na edição substitui o anterior', (await reminders.count()) === 1 && /21h/.test(await reminders.first().innerText()), (await reminders.first().innerText()).replace(/\n/g, ' '));

  await page.goto(`${BASE}/agenda?novo=1`);
  await dialog.getByLabel('Título').fill('Voo');
  await dialog.getByLabel('Início').fill('04:30');
  await dialog.getByLabel('Término').fill('05:30');
  await save();
  await page.getByRole('tab', { name: 'Dia' }).click();
  check('Agenda — compromisso de madrugada aparece na visão do dia', await page.getByRole('button', { name: /Voo/ }).waitFor({ timeout: 5000 }).then(() => true, () => false));
  await shot(page, '11-mobile-agenda-dia');

  await page.goto(`${BASE}/tarefas?novo=1`);
  await dialog.getByLabel('Título').fill('Pagar boleto');
  await dialog.getByLabel('Data').fill('2026-11-25');
  await dialog.getByLabel('Horário (opcional)').fill('10:00');
  await dialog.getByLabel('Lembrete').selectOption('30');
  await save();
  await page.goto(`${BASE}/agenda`);
  const alert = page.getByRole('button', { name: 'Cancelar lembrete Pagar boleto' });
  await alert.waitFor({ timeout: 5000 });
  await page.goto(`${BASE}/tarefas?view=pending`);
  const box = await page.getByRole('button', { name: 'Concluir Pagar boleto' }).evaluate((el) => parseFloat(getComputedStyle(el, '::before').height));
  await page.getByRole('button', { name: /^Pagar boleto/ }).click();
  check('Tarefas — abrir uma tarefa não sobe o teclado', await dialog.getByLabel('Título').evaluate((el) => el !== document.activeElement));
  await dialog.getByLabel('Data').fill('');
  await save();
  await page.goto(`${BASE}/agenda`);
  await page.getByRole('heading', { name: 'Lembretes' }).waitFor();
  await page.waitForTimeout(500);
  check('Tarefas — tirar a data cancela o aviso', (await alert.count()) === 0);
  check('Tarefas — área de toque para concluir tem 44px', box >= 43, `${box}px`);
  await ctx.close();
}

async function foco() {
  const { ctx, page } = await phone();
  await page.goto(`${BASE}/foco`);
  await page.getByRole('button', { name: /Iniciar/ }).first().click();
  await page.getByText(/Mission Mode · em foco/).waitFor({ timeout: 5000 });
  await shot(page, '12-mobile-foco');
  await page.getByRole('link', { name: 'Minimizar' }).click();
  await page.waitForURL(`${BASE}/`);
  check('Foco — dá para sair da tela sem encerrar a sessão', await page.getByRole('link', { name: /0\/\d+ min/ }).waitFor({ timeout: 5000 }).then(() => true, () => false));
  await ctx.close();
}

async function notas() {
  const { ctx, page } = await phone();
  await page.goto(`${BASE}/notas?novo=1`);
  const editor = page.locator('.ProseMirror');
  await editor.waitFor({ timeout: 10000 });
  await editor.fill('Texto digitado e app minimizado na hora');
  // Sai do app antes dos 800 ms do salvamento automático.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
  await page.reload();
  check('Notas — fechar o app logo após digitar não perde o texto', await page.getByText('Texto digitado e app minimizado na hora').first().waitFor({ timeout: 5000 }).then(() => true, () => false));

  await page.getByText('Texto digitado e app minimizado na hora').first().click();
  await editor.waitFor();
  const setItem = await page.evaluateHandle(() => Storage.prototype.setItem);
  // Banco indisponível: só a gravação dos dados falha; o rascunho continua podendo ser guardado.
  await page.evaluate((original) => {
    Storage.prototype.setItem = function (k, v) { if (!k.startsWith('jarvis:rascunho:') && String(v).includes('segunda versão')) throw new Error('banco indisponível'); return original.call(this, k, v); };
  }, setItem);
  await editor.fill('segunda versão importante');
  const draft = () => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('jarvis:rascunho:')).length);
  await page.waitForTimeout(1500);
  const status = await page.getByText('não salvo — tentando de novo').isVisible();
  check('Notas — falha ao salvar é avisada e o texto fica guardado', status && (await draft()) === 1, `aviso: ${status}, rascunhos: ${await draft()}`);
  await page.reload();
  await page.getByRole('button', { name: /segunda versão|Texto digitado/ }).first().click();
  await editor.waitFor();
  check('Notas — o texto não salvo volta ao abrir a nota', /segunda versão importante/.test(await editor.innerText()));
  await page.waitForTimeout(800);
  check('Notas — e é salvo assim que possível', (await draft()) === 0);
  await ctx.close();
}

async function semInternet() {
  const { ctx, page } = await phone({ serviceWorkers: 'allow' });
  await page.goto(BASE);
  await page.waitForSelector('text=Franklin');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(async () => (await caches.keys()).length > 0 && (await (await caches.open((await caches.keys())[0])).keys()).length > 20, null, { timeout: 15000 });
  await page.reload();
  await ctx.setOffline(true);
  await page.goto(`${BASE}/relatorios`);
  check('Sem internet — abre uma tela nunca visitada', await page.getByRole('heading', { name: 'Relatórios' }).waitFor({ timeout: 8000 }).then(() => true, () => false));
  await page.goto(`${BASE}/notas?novo=1`);
  check('Sem internet — editor de notas abre', await page.locator('.ProseMirror').waitFor({ timeout: 8000 }).then(() => true, () => false));
  await ctx.setOffline(false);
  await ctx.close();
}

async function falhaDeTela() {
  const { ctx, page } = await phone();
  let blocked = true;
  await page.route('**/assets/Reports-*.js', (route) => (blocked ? route.abort() : route.continue()));
  await page.goto(`${BASE}/relatorios`);
  const alert = page.getByRole('alert').filter({ hasText: 'Esta tela encontrou um problema' });
  check('Falha numa tela — mostra saída em vez de tela branca', await alert.waitFor({ timeout: 10000 }).then(() => true, () => false));
  await shot(page, '13-mobile-falha');
  await page.getByRole('navigation', { name: 'Navegação' }).getByRole('link', { name: 'Início' }).click();
  check('Falha numa tela — as outras continuam funcionando', await page.getByText('Franklin').first().waitFor({ timeout: 5000 }).then(() => true, () => false));
  blocked = false;
  await ctx.close();
}

async function manha() {
  const { ctx, page } = await phone({ now: '2026-11-23T11:00:00Z' });
  await page.goto(BASE);
  const toast = page.locator('[aria-live="assertive"]').getByText('Bom dia, Franklin.');
  check('Briefing da manhã — aparece na primeira abertura do dia', await toast.waitFor({ timeout: 8000 }).then(() => true, () => false));
  await shot(page, '14-mobile-briefing');
  await page.reload();
  await page.waitForSelector('text=Franklin');
  await page.waitForTimeout(800);
  check('Briefing da manhã — não se repete no mesmo dia', (await toast.count()) === 0);
  await ctx.close();
}

// Cenários independentes, em paralelo; um que trave conta como falha e não impede os outros.
await Promise.all([voz, agenda, foco, notas, semInternet, falhaDeTela, manha].map((run) => run().catch((e) => check(`Cenário “${run.name}” concluído`, false, e.message.split('\n')[0]))));
check('Celular — sem erros de JavaScript', errors.filter((e) => !/Reports-|dynamically imported/.test(e)).length === 0, errors.slice(0, 3).join(' | '));
await browser.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} verificações passaram`);
process.exit(failed ? 1 : 0);
