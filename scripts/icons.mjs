// Gera os ícones PNG do app a partir de public/icon.svg: node scripts/icons.mjs
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync } from 'node:fs';
const { chromium } = createRequire(import.meta.url)('playwright');

const svg = readFileSync('public/icon.svg', 'utf8');
const square = svg.replace(' rx="112"', ''); // o sistema aplica o próprio recorte
// Barra de status do Android: só a silhueta, em branco sobre transparente.
const badge = svg.replace(/<rect[^>]*>/, '').replace(/fill="url\(#g\)"/, 'fill="#fff"')
  .replace(/stroke="#[0-9A-F]{6}" stroke-opacity="[.\d]+" stroke-width="\d+"/gi, 'stroke="#fff" stroke-width="22"').replace('viewBox="0 0 512 512"', 'viewBox="80 80 352 352"');

const ICONS = [
  ['icon-192', 192, svg], ['icon-512', 512, svg], ['maskable-512', 512, square], ['apple-touch-icon', 180, square], ['badge-96', 96, badge],
];
mkdirSync('public/icons', { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.E2E_CHROMIUM_PATH });
const page = await browser.newPage();
for (const [name, size, source] of ICONS) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<style>*{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${source}`);
  await page.screenshot({ path: `public/icons/${name}.png`, omitBackground: true });
}
await browser.close();
console.log(`${ICONS.length} ícones em public/icons`);
