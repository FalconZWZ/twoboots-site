// Builds the suitcase business cards: vizitki.html (source) → print PDFs and PNG previews.
// Run from this folder: npm i --no-save qrcode && node make.js  (needs Playwright's Chromium and Ghostscript)
const fs = require('fs'), path = require('path');
const QR = require('qrcode');
const { chromium } = require('playwright');
const { execFileSync } = require('child_process');
const OUT = __dirname;
const URL_QR = 'https://www.two-boots.ru/catalog?cat=bags&utm_source=vizitka&utm_medium=print';

(async () => {
  const qr = (await QR.toString(URL_QR, { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#0F161D', light: '#FFFFFF' } }))
    .replace('<svg ', '<svg class="qr-svg" ');
  const mark = (ink) => `<svg viewBox="0 0 100 100"><g fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M12 40 C 30 18, 48 18, 50 38 C 52 58, 70 58, 88 36" stroke="${ink}" stroke-width="9"/><path d="M12 62 C 30 84, 48 84, 50 64 C 52 44, 70 44, 88 66" stroke="#FF4B2B" stroke-width="9"/><circle cx="12" cy="40" r="5.5" fill="${ink}"/><circle cx="88" cy="66" r="5.5" fill="#FF4B2B"/></g></svg>`;
  const word = `<span class="cap">T</span><span class="low">w</span><span class="cap acc">O</span> <span class="low">b</span><span class="cap acc">OO</span><span class="low">ts</span>`;
  const brand = ink => `<div class="brand"><span class="m">${mark(ink)}</span><span class="word">${word}</span></div>`;

  const html = `<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8">
<title>Two Boots — визитка «Хочешь такой?»</title>
<!-- Визитка 90×50 мм, вылеты по 2 мм с каждой стороны (страница 94×54 мм).
     Всё важное — не ближе 3 мм к линии реза (5 мм от края страницы).
     Пересобрать PDF/PNG: node make.js (лежит рядом, нужен пакет qrcode и playwright). -->
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Unbounded:wght@500;800&family=Manrope:wght@500;600;800&family=Space+Mono:wght@400;700&display=block">
<style>
  @page { size: 94mm 54mm; margin: 0; }
  :root { --ink:#0F161D; --ink-soft:#51606B; --paper:#F1F5F7; --accent:#FF4B2B; --light:#EAF1F5; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { background: #888; }
  body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .page { width: 94mm; height: 54mm; position: relative; overflow: hidden; page-break-after: always; break-after: page; }
  .page:last-child { page-break-after: auto; break-after: auto; }
  .safe { position: absolute; inset: 5mm; }
  .brand { display: flex; align-items: center; gap: 1.6mm; }
  .brand .m { width: 6mm; height: 6mm; display: block; }
  .brand .m svg { width: 100%; height: 100%; display: block; }
  .brand .word { font-family: Unbounded, sans-serif; font-size: 8.5pt; line-height: 1; white-space: nowrap; }
  .word .cap { font-weight: 800; } .word .low { font-weight: 500; } .word .acc { color: var(--accent); }
  h1 { font-family: Unbounded, sans-serif; font-weight: 800; line-height: .98; letter-spacing: -.01em; }
  h1 em { font-style: normal; color: var(--accent); }
  .lead { font-family: Manrope, sans-serif; font-weight: 600; }
  .site { font-family: 'Space Mono', monospace; font-weight: 700; letter-spacing: .02em; }

  /* Front A: dark, black suitcase at the airport */
  .front-a { background: var(--ink); color: var(--light); }
  .front-a .photo { position: absolute; top: 0; right: 0; bottom: 0; width: 33mm;
    /* central sharp part of the 900×900 photo (x 220–680, y 60–840) fills the column */
    background: url(../../images/two-boots-s-black.jpg) no-repeat; background-size: 62.3mm 62.3mm; background-position: -12.9mm -4.15mm; }
  .front-a .photo::before { content: ""; position: absolute; inset: 0 auto 0 0; width: 11mm; background: linear-gradient(90deg, var(--ink), rgba(15,22,29,0)); }
  .front-a .safe { right: 31mm; display: flex; flex-direction: column; }
  .front-a h1 { font-size: 20pt; margin-top: auto; }
  .front-a .lead { font-size: 7pt; line-height: 1.3; color: #B9C6CE; margin-top: 2.2mm; max-width: 50mm; }
  .front-a .site { font-size: 6.5pt; color: var(--accent); margin-top: auto; }

  /* Front B: light, two suitcases on white */
  .front-b { background: #fff; color: var(--ink); }
  .front-b .photo { position: absolute; top: 0; right: 0; bottom: 0; width: 49mm;
    background: url(../../images/hero-suitcases.jpg) no-repeat; background-size: 54.9mm 54.9mm; background-position: -6mm 0.1mm; }
  .front-b .safe { right: 46mm; display: flex; flex-direction: column; }
  .front-b h1 { font-size: 15.5pt; margin-top: auto; }
  .front-b .lead { font-size: 6.8pt; line-height: 1.3; color: var(--ink-soft); margin-top: 2mm; }
  .front-b .site { font-size: 6.3pt; color: var(--accent); margin-top: auto; }

  /* Back: contacts + QR */
  .back { background: var(--paper); color: var(--ink); }
  .back .accent-bar { position: absolute; left: 0; right: 0; bottom: 0; height: 5mm; background: var(--accent); }
  .back .safe { bottom: 7.2mm; }
  .back .safe { display: grid; grid-template-columns: 1fr 22mm; column-gap: 5mm; }
  .back .info { display: flex; flex-direction: column; }
  .back .lead { font-size: 7pt; line-height: 1.35; margin-top: 2.6mm; }
  .back .lead b { font-weight: 800; }
  .back .contacts { margin-top: auto; font-family: Manrope, sans-serif; }
  .back .phone { font-size: 9.5pt; font-weight: 800; letter-spacing: .01em; }
  .back .msg { font-size: 6.3pt; font-weight: 600; color: var(--ink-soft); margin-top: .6mm; }
  .back .site { font-size: 6.5pt; margin-top: 1.2mm; }
  .back .qr { align-self: center; text-align: center; }
  .back .qr-tile { background: #fff; padding: 1.6mm; border-radius: 1.6mm; }
  .back .qr-svg { width: 100%; height: auto; display: block; }
  .back .qr p { font-family: Manrope, sans-serif; font-weight: 800; font-size: 6pt; line-height: 1.2; margin-top: 1.3mm; }
</style></head><body>

<section class="page front-a" id="front-a">
  <div class="photo"></div>
  <div class="safe">
    ${brand('#EAF1F5')}
    <h1>Хочешь<br><em>такой?</em></h1>
    <p class="lead">Алюминиевый чемодан для коньков, сборов и соревнований</p>
    <p class="site">two-boots.ru</p>
  </div>
</section>

<section class="page front-b" id="front-b">
  <div class="photo"></div>
  <div class="safe">
    ${brand('#0F161D')}
    <h1>Хочешь<br><em>такой?</em></h1>
    <p class="lead">Алюминиевые чемоданы для коньков и сборов</p>
    <p class="site">two-boots.ru</p>
  </div>
</section>

<section class="page back" id="back">
  <div class="accent-bar"></div>
  <div class="safe">
    <div class="info">
      ${brand('#0F161D')}
      <p class="lead"><b>Чемоданы из алюминия</b> для коньков и формы. Размеры M и XL, серебро, чёрный и графит. Доставка по России.</p>
      <div class="contacts">
        <div class="phone">+7 (926) 349-75-86</div>
        <div class="msg">WhatsApp · Telegram · звонок</div>
        <div class="site">www.two-boots.ru</div>
      </div>
    </div>
    <div class="qr">
      <div class="qr-tile">${qr}</div>
      <p>Наведи камеру —<br>смотри чемоданы</p>
    </div>
  </div>
</section>
</body></html>`;
  fs.writeFileSync(path.join(OUT, 'vizitki.html'), html);

  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto('file://' + path.join(OUT, 'vizitki.html'), { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  const pdf = async (file, show) => {
    await page.evaluate(ids => document.querySelectorAll('.page').forEach(p => p.style.display = ids.includes(p.id) ? '' : 'none'), show);
    // Chromium rounds the page up (≈94.2×54.4 mm), so the card sits top-left of a slightly larger page;
    // Ghostscript trims it to exactly 94×54 mm and turns all text into outlines for the print shop.
    const raw = path.join(require('os').tmpdir(), 'raw-' + file);
    await page.pdf({ path: raw, width: '94mm', height: '54mm', printBackground: true });
    const W = 94 / 25.4 * 72, H = 54 / 25.4 * 72;
    execFileSync('gs', ['-q', '-dBATCH', '-dNOPAUSE', '-dSAFER', '-sDEVICE=pdfwrite', '-dPDFSETTINGS=/prepress', '-dNoOutputFonts',
      '-dDEVICEWIDTHPOINTS=' + W.toFixed(2), '-dDEVICEHEIGHTPOINTS=' + H.toFixed(2), '-dFIXEDMEDIA',
      '-o', path.join(OUT, file), '-c', `<</PageOffset [0 ${-(154.08 - H).toFixed(2)}]>> setpagedevice`, '-f', raw]);
  };
  await pdf('vizitka-A-temnaya.pdf', ['front-a', 'back']);
  await pdf('vizitka-B-svetlaya.pdf', ['front-b', 'back']);
  await page.evaluate(() => document.querySelectorAll('.page').forEach(p => p.style.display = ''));
  // previews cut to the trim line (90×50 mm), as the card will look after cutting
  const shot = await browser.newPage({ deviceScaleFactor: 2 });
  await shot.goto('file://' + path.join(OUT, 'vizitki.html'), { waitUntil: 'networkidle' });
  await shot.evaluate(() => document.fonts.ready);
  for (const id of ['front-a', 'front-b', 'back']) {
    const box = await shot.locator('#' + id).boundingBox();
    const mm = box.width / 94;
    await shot.screenshot({ path: path.join(OUT, `preview-${id}.png`), clip: { x: box.x + 2 * mm, y: box.y + 2 * mm, width: 90 * mm, height: 50 * mm } });
  }
  await browser.close();
  console.log('done');
})();
