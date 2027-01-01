// Clicks through the built page the way a visitor does, at a phone and a desktop width.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';

const TYPES = { html: 'text/html', js: 'text/javascript', json: 'application/json' };
const GOOD = 'const a = `query Shop { shop { name } }`;';
const NO_KEY = '`mutation R($i: RefundInput!) { refundCreate(input: $i) { userErrors { message } } }`';
let browser, server, url, app;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname.replace(/\/$/, '/index.html');
    try {
      const body = readFileSync(new URL(`../dist${path}`, import.meta.url));
      res.writeHead(200, { 'content-type': TYPES[path.split('.').at(-1)] || 'application/octet-stream' }).end(body);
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
  page.on('request', (r) => { if (r.postData() || !r.url().startsWith(url)) sent.push(r.url()); });
  const settled = () => page.waitForFunction(() => !/^(Loading|Reading)/.test(document.querySelector('#status').textContent) && (document.querySelector('#out h2') || document.querySelector('#status').textContent));
  const title = async () => { await settled(); return page.locator('#out h2').first().innerText(); };
  const paste = async (text) => { await page.fill('#paste', text); await page.click('#check'); return title(); };

  await page.goto(url);
  assert.equal(await page.inputValue('#to'), '2026-10');
  await page.setInputFiles('#folder', join(app, 'good'));
  assert.equal(await title(), 'Nothing found that breaks on 2026-10');
  await page.setInputFiles('#folder', join(app, 'mixed'));
  assert.match(await title(), /^1 problem on 2026-10$/);
  const shown = await page.innerText('#out');
  assert.match(shown, /src\/view\.phtml:1/);
  assert.match(shown, /Left out folders: mixed\/build/);
  assert.match(shown, /Left out file types: .*\.md/);

  await page.click('#sample');
  assert.match(await title(), /^3 problems on 2026-10/);

  assert.match(await paste('query A { shop { shopPolicies { createdAt } } }'), /^Partly checked/);
  assert.match(await paste('q = "query A(" + v + ") { shop { name } }"'), /^Not checked/);
  assert.equal(await paste('query A { shop { name } }'), 'Nothing found that breaks on 2026-10');

  // A green result must not stay when the next check fails.
  await page.route('**/admin_2027-01*', (r) => r.abort());
  await page.selectOption('#to', '2027-01');
  await settled();
  assert.equal(await page.innerText('#out'), '');
  assert.match(await page.innerText('#status'), /^Nothing was checked/);
  await page.selectOption('#to', '2026-10');
  assert.match(await title(), /^Nothing found/);
  await page.evaluate(() => { File.prototype.text = () => Promise.reject(new Error('no')); });
  await page.setInputFiles('#folder', join(app, 'good'));
  await settled();
  assert.doesNotMatch(await page.innerText('#out'), /Nothing found/);
  assert.match(await page.innerText('#out'), /could not read these files\s+good\/src\/a\.js/i);

  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.deepEqual(errors, []);
  assert.deepEqual(sent, []);
});
