import { scan } from '../src/scan.mjs';
import { APIS, isCandidate, loadPair, VERSIONS } from '../src/schemas.mjs';

const $ = (id) => document.getElementById(id);
// Everything is read except what cannot hold an app's own queries. What is left out is named in the result.
const OTHER = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|psd|ttf|otf|woff2?|eot|mp[34]|mov|webm|wav|pdf|zip|t?gz|tar|jar|wasm|so|dll|exe|pyc|class|map|lock|css|scss|less|sqlite|db|md|mdx|markdown)$|(\.env(\.[^/]*)?|\.DS_Store)$/i;
const IGNORED = /(^|\/)(node_modules|vendor|dist|build|\.git|\.next|\.cache|venv|\.venv|coverage)(?=\/)/;
// Generated schema copies contain every type name, not the app's own calls.
const GENERATED = /(\.min\.js|\.lock|-lock\.json|\.d\.ts|schema\.(json|graphql)|\.schema\.json|(^|\/)admin\.types\.ts)$/i;
const MAX = 2_000_000;

const EXAMPLE = `# Example: a refund with no key, and a field removed in 2026-04.
mutation Refund($input: RefundInput!) {
  refundCreate(input: $input) {
    userErrors { field message }
  }
}

mutation SetOne {
  inventorySetQuantities(input: {
    name: "available", reason: "correction",
    quantities: [{ inventoryItemId: "gid://shopify/InventoryItem/1", locationId: "gid://shopify/Location/1", quantity: 5, compareQuantity: 4 }]
  }) @idempotent(key: "stock-1") { userErrors { message } }
}`;

const stable = VERSIONS.filter((v) => !isCandidate(v));
const option = (v) => new Option(isCandidate(v) ? `${v} (release candidate of 17 Dec)` : v, v);
VERSIONS.slice(0, -1).forEach((v) => $('from').add(option(v)));
$('from').value = '2026-01';
function fillTo(keep) {
  $('to').replaceChildren(...VERSIONS.filter((v) => v > $('from').value).map(option));
  $('to').value = keep && keep > $('from').value ? keep : stable.at(-1) > $('from').value ? stable.at(-1) : VERSIONS.at(-1);
}
fillTo();

async function read(api, version) {
  const res = await fetch(`schemas/${api}_${version}.json.gz`);
  if (!res.ok) throw new Error(`Could not load the ${version} schema (${res.status}).`);
  return new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).json();
}

const el = (tag, cls, ...kids) => { const n = document.createElement(tag); if (cls) n.className = cls; n.append(...kids); return n; };
const where = (x) => el('code', '', `${x.file}:${x.line}`);
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const list = (items, render) => el('ol', '', ...items.map((i) => el('li', '', ...render(i))));

const some = (uses) => `${uses.slice(0, 5).map((u) => `${u.file}:${u.line}`).join(', ')}${uses.length > 5 ? ` and ${uses.length - 5} more` : ''}`;

function heading(r, to) {
  const open = r.open + r.tooLarge.length + r.failed.length;
  if (r.breaks.length) return ['bad', `${count(r.breaks.length, 'problem')} on ${to}${open ? `, and ${count(open, 'thing')} to look at` : ''}`];
  if (r.clear && !open) return ['ok', `Nothing found that breaks on ${to}`];
  if (r.checked) return ['warn', `Partly checked: no problem in ${count(r.checked, 'query', 'queries')} for ${to}, but ${count(open, 'thing')} to look at`];
  return ['warn', open ? `Not checked: ${count(open, 'thing')} to look at` : 'No Shopify queries found'];
}

function show(r, from, to) {
  const out = $('out');
  const add = (...n) => out.append(...n);
  const [colour, title] = heading(r, to);
  add(el('h2', colour, title), el('p', 'soft', `Checked ${count(r.checked, 'query or fragment', 'queries and fragments')} in ${count(r.files, 'file')}, ${from} to ${to}.`));
  if (r.breaks.length) add(list(r.breaks, (b) => [where(b), el('br'), b.message, ...(b.reason ? [el('div', '', `Shopify: ${b.reason}`)] : []), el('div', 'soft', `${APIS[b.api]} API, ${b.operation}`)]));
  if (r.unread.length) add(el('h2', '', 'Could not check'), list(Object.entries(Object.groupBy(r.unread, (u) => u.why)), ([why, places]) => [`${why[0].toUpperCase()}${why.slice(1)}.`, el('br'), el('code', '', some(places))]));
  if (r.failed.length) add(el('h2', '', 'Your browser could not read these files'), list(r.failed, (f) => [el('code', '', f)]));
  if (r.tooLarge.length) add(el('h2', '', 'Too large to read'), list(r.tooLarge, (f) => [el('code', '', f), ' is over 2 MB.']));
  if (r.values.length) add(el('h2', '', 'Check by hand'), list(r.values, (v) => [
    where(v), el('br'), v.text,
    ...(v.reason ? [el('div', '', v.reason)] : []),
    ...(v.uses ? [el('div', v.uses.length ? 'warn' : 'soft', v.uses.length ? `The name appears at ${some(v.uses)}.` : 'The name does not appear in the files checked.')] : []),
  ]));
  if (r.alreadyInvalid.length) add(el('h2', '', `Already invalid on ${from}`), el('p', '', `Only errors new in ${to} are listed as problems. Check that ${from} is the version you use.`), list(r.alreadyInvalid, (a) => [where(a), el('br'), a.message]));
  if (r.notShopify.length) add(el('h2', '', 'Matches no Shopify schema'), el('p', '', `No field or type here is in Shopify's ${from} or ${to} schema. It was removed before ${from}, or it is for another service.`), list(r.notShopify, (n) => [where(n)]));
  if (r.commented.length) add(el('h2', '', 'Looks commented out'), el('p', '', 'If any of this runs, it is a problem.'), list(r.commented, (c) => [where(c), el('br'), c.message]));
  const names = (l) => `${l.slice(0, 5).join(', ')}${l.length > 5 ? ` and ${l.length - 5} more` : ''}`;
  if (r.generated.length) add(el('p', 'soft', `Left out as generated: ${names(r.generated)}.`));
  if (r.folders.length) add(el('p', 'soft', `Left out folders: ${names(r.folders)}.`));
  if (r.other.length) add(el('p', 'soft', `Left out file types: ${names(r.other)}.`));
  if (r.pins.length) {
    const by = Object.groupBy(r.pins, (p) => p.version);
    add(el('h2', '', 'Version strings in your files'), list(Object.keys(by).sort(), (v) => [el('code', '', v), ` ${some(by[v])}`]));
  }
  const b = el('button', '', 'Download result as JSON');
  b.onclick = () => {
    const a = el('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify({ from, to, ...r }, null, 2)], { type: 'application/json' }));
    a.download = `shopify-${from}-to-${to}.json`; a.click(); URL.revokeObjectURL(a.href);
  };
  add(el('div', 'row', b));
}

let last;
async function run(picked) {
  last = picked;
  const { files, ...left } = picked;
  const from = $('from').value, to = $('to').value;
  // An older result must never stand next to a newer question.
  $('out').replaceChildren();
  $('status').textContent = `Loading Shopify's ${from} and ${to} schemas`;
  try {
    const [pair, idempotent] = await Promise.all([loadPair(from, to, read), fetch('idempotent.json').then((r) => { if (!r.ok) throw new Error(`Could not load the key rules (${r.status}).`); return r.json(); })]);
    if (last !== picked || from !== $('from').value || to !== $('to').value) return;
    show({ ...scan(files, pair, idempotent, to), tooLarge: [], failed: [], generated: [], folders: [], other: [], ...left }, from, to);
    $('status').textContent = '';
  } catch (e) {
    if (last !== picked || from !== $('from').value || to !== $('to').value) return;
    $('out').replaceChildren();
    $('status').textContent = `Nothing was checked. ${e.message}`;
  }
}

/** list: [{ path, file }], or [{ path }] for a folder that was not opened. */
async function readFiles(list) {
  const inside = ({ path }) => path.slice(path.indexOf('/')).match(IGNORED);
  const unique = (l) => [...new Set(l)];
  const folders = unique(list.filter(inside).map((f) => f.path.slice(0, f.path.indexOf('/') + inside(f).index + inside(f)[0].length)));
  const source = list.filter((f) => !inside(f));
  const own = source.filter(({ path }) => !OTHER.test(path));
  const written = own.filter(({ path }) => !GENERATED.test(path));
  const small = written.filter(({ file }) => file.size < MAX);
  const files = [], failed = [], binary = [];
  await Promise.all(small.map(async ({ path, file }) => {
    try {
      const text = await file.text();
      if (text.includes('\0')) binary.push(path); else files.push({ path, text });
    } catch { failed.push(path); }
  }));
  const type = (path) => (/\.env(\.[^/]*)?$/.test(path) ? '.env' : path.match(/[^/]*?(\.[^./]+)$/)?.[1] || path.split('/').at(-1));
  return {
    files: files.sort((a, b) => (a.path < b.path ? -1 : 1)), failed, folders,
    tooLarge: written.filter((f) => !small.includes(f)).map((f) => f.path),
    generated: own.filter((f) => !written.includes(f)).map((f) => f.path),
    other: unique([...source.filter((f) => OTHER.test(f.path)).map((f) => f.path), ...binary].map(type)),
  };
}

async function entries(entry, prefix = '') {
  const path = prefix + entry.name;
  if (entry.isFile) return [{ path, file: await new Promise((ok, no) => entry.file(ok, no)) }];
  if (prefix && IGNORED.test(`/${entry.name}/`)) return [{ path: `${path}/` }];
  const reader = entry.createReader(), all = [];
  for (;;) {
    const batch = await new Promise((ok, no) => reader.readEntries(ok, no));
    if (!batch.length) break;
    for (const child of batch) all.push(...await entries(child, `${path}/`));
  }
  return all;
}

/** Reads what was picked, then checks it. A failure to read is shown, and no older result stays. */
async function pickFrom(get) {
  const mine = last = {};
  $('out').replaceChildren();
  $('status').textContent = 'Reading files';
  try {
    const picked = await readFiles(await get());
    if (last === mine) await run(picked);
  } catch (e) {
    if (last !== mine) return;
    last = undefined;
    $('status').textContent = `Nothing was checked. ${e.message}`;
  }
}

$('pick').onclick = () => $('folder').click();
$('folder').onchange = async (e) => { const all = [...e.target.files].map((file) => ({ path: file.webkitRelativePath, file })); e.target.value = ''; await pickFrom(() => all); };
$('check').onclick = () => { if ($('paste').value.trim()) run({ files: [{ path: 'pasted', text: $('paste').value }] }); else $('paste').focus(); };
$('sample').onclick = () => { $('paste').value = EXAMPLE; run({ files: [{ path: 'pasted', text: EXAMPLE }] }); };
$('drop').ondragover = (e) => { e.preventDefault(); $('drop').classList.add('over'); };
$('drop').ondragleave = () => $('drop').classList.remove('over');
$('drop').ondrop = (e) => {
  e.preventDefault();
  $('drop').classList.remove('over');
  const roots = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry()).filter(Boolean);
  pickFrom(async () => (await Promise.all(roots.map((r) => entries(r)))).flat());
};

let changes;
async function showChanges() {
  if (!$('all').open) return;
  changes ??= (await (await fetch('changes.json')).json()).changes;
  const from = $('from').value, to = $('to').value;
  $('changes').replaceChildren(...changes.filter((c) => c.from >= from && c.to <= to).map((c) => el('li', '', el('span', 'soft', `${c.to} ${APIS[c.api]} `), c.change)));
}
$('all').ontoggle = showChanges;
$('from').onchange = () => { fillTo($('to').value); showChanges(); if (last?.files) run(last); };
$('to').onchange = () => { showChanges(); if (last?.files) run(last); };
