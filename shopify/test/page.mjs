// Clicks through the built page the way a visitor does, at a phone and a desktop width.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';

// The response headers of the release, so the page is tested under its own content policy.
const HEADERS = Object.fromEntries(readFileSync(new URL('../dist/_headers', import.meta.url), 'utf8').split('\n').slice(1).filter(Boolean).map((l) => l.trim().split(/: (.*)/)));
const TYPES = { html: 'text/html', js: 'text/javascript', json: 'application/json' };
const GOOD = 'const a = `query Shop { shop { name } }`;';
const NO_KEY = '`mutation R($i: RefundInput!) { refundCreate(input: $i) { userErrors { message } } }`';
let browser, server, url, app;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname.replace(/\/$/, '/index.html');
    try {
      const body = readFileSync(new URL(`../dist${path}`, import.meta.url));
      res.writeHead(200, { ...HEADERS, 'content-type': TYPES[path.split('.').at(-1)] || 'application/octet-stream' }).end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  url = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });
  app = mkdtempSync(join(tmpdir(), 'app-'));
  for (const d of ['good/src', 'mixed/src', 'mixed/build']) mkdirSync(join(app, d), { recursive: true });
  writeFileSync(join(app, 'good/src/a.js'), GOOD);
  writeFileSync(join(app, 'mixed/src/a.js'), GOOD);
  writeFileSync(join(app, 'mixed/src/view.phtml'), NO_KEY);
  writeFileSync(join(app, 'mixed/src/notes.md'), NO_KEY);
  writeFileSync(join(app, 'mixed/build/out.js'), NO_KEY);
  writeFileSync(join(app, 'mixed/.env.local'), NO_KEY);
});
after(async () => { await browser?.close(); server.close(); rmSync(app, { recursive: true, force: true }); });

for (const width of [390, 1280]) test(`a visitor's path at ${width} px`, async () => {
  const page = await browser.newPage({ viewport: { width, height: 844 } });
  const errors = [], sent = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('request', (r) => { if (r.postData() || !r.url().startsWith(url)) sent.push(r.url()); });
  const settled = () => page.waitForFunction(() => !/^Reading/.test(document.querySelector('#status').textContent) && (document.querySelector('#out h2') || document.querySelector('#status').textContent));
  const title = async () => { await settled(); return page.locator('#out h2').first().innerText(); };

  await page.goto(url);
  await page.setInputFiles('#folder', join(app, 'good'));
  assert.equal(await title(), 'No call to list. This is not a pass.');
  assert.match(await page.innerText('#out'), /None of the 17 names is written anywhere in what was read/);

  await page.setInputFiles('#folder', join(app, 'mixed'));
  assert.equal(await title(), '1 call written without an @idempotent key');
  const shown = await page.innerText('#out');
  assert.match(shown, /src\/view\.phtml:1/);
  assert.match(shown, /Folders: mixed\/build/);
  assert.match(shown, /File types: .*\.md/);

  await page.click('#sample');
  assert.equal(await title(), '1 call written without an @idempotent key');
  assert.match(await page.innerText('#out'), /1 other place has one of the 17 names/);
  // The answer is on the screen without scrolling.
  const box = await page.locator('#out h2').first().boundingBox();
  assert.ok(box.y >= 0 && box.y < 400, `heading at ${box.y}`);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${width}.png`, fullPage: true });

  // An older result must not stay when the next read fails.
  await page.evaluate(() => { File.prototype.text = () => Promise.reject(new Error('no')); });
  await page.setInputFiles('#folder', join(app, 'mixed'));
  assert.equal(await title(), 'No call to list. This is not a pass.');
  assert.match(await page.innerText('#out'), /could not open: .*mixed\/src\/a\.js/);

  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.deepEqual(errors, []);
  assert.deepEqual(sent, []);
});
