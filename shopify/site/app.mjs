import { scan } from '../src/scan.mjs';
import { APIS, loadPair, releasedAt, VERSIONS } from '../src/schemas.mjs';

const $ = (id) => document.getElementById(id);
const SOURCE = /\.(graphql|gql|[cm]?[jt]sx?|vue|svelte|astro|liquid|py|rb|erb|php|go|java|kt|cs|rs|ex|exs|swift|dart|scala|sh|json|ya?ml|toml)$/i;
const IGNORED = /(^|\/)(node_modules|vendor|dist|build|\.git|\.next|\.cache|venv|\.venv|coverage)\//;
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

const stable = VERSIONS.filter((v) => releasedAt(v) <= new Date());
const option = (v) => new Option(stable.includes(v) ? v : `${v} (release candidate)`, v);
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
  if (r.breaks.length) return ['bad', `${count(r.breaks.length, 'problem')} on ${to}`];
  if (r.clear && !r.tooLarge.length) return ['ok', `Nothing found that breaks on ${to}`];
  if (r.checked || r.unread.length) return ['warn', `No problem found in what could be read, but ${count(r.values.length + r.unread.length + r.alreadyInvalid.length + r.tooLarge.length, 'thing needs', 'things need')} a look`];
  return ['warn', 'No Shopify queries found'];
}

function show(r, from, to) {
  const out = $('out');
  out.replaceChildren();
  const add = (...n) => out.append(...n);
  const [colour, title] = heading(r, to);
  add(el('h2', colour, title), el('p', 'soft', `Checked ${count(r.checked, 'operation')} in ${count(r.files, 'file')}, ${from} to ${to}.`));
  if (r.breaks.length) add(list(r.breaks, (b) => [where(b), el('br'), b.message, ...(b.reason ? [el('div', '', `Shopify: ${b.reason}`)] : []), el('div', 'soft', `${APIS[b.api]} API, ${b.operation}`)]));
  if (r.unread.length) add(el('h2', '', 'Could not check'), list(Object.entries(Object.groupBy(r.unread, (u) => u.why)), ([why, places]) => [`${why[0].toUpperCase()}${why.slice(1)}.`, el('br'), el('code', '', some(places))]));
  if (r.tooLarge.length) add(el('h2', '', 'Too large to read'), list(r.tooLarge, (f) => [el('code', '', f), ' is over 2 MB.']));
  if (r.values.length) add(el('h2', '', 'Check by hand'), list(r.values, (v) => [
    where(v), el('br'), v.text,
    ...(v.reason ? [el('div', '', v.reason)] : []),
    ...(v.uses ? [el('div', v.uses.length ? 'warn' : 'soft', v.uses.length ? `The name appears at ${some(v.uses)}.` : 'The name does not appear in the files checked.')] : []),
  ]));
  if (r.alreadyInvalid.length) add(el('h2', '', `Already invalid on ${from}`), el('p', '', `Only errors new in ${to} are listed as problems. Check that ${from} is the version you use.`), list(r.alreadyInvalid, (a) => [where(a), el('br'), a.message]));
  if (r.notShopify.length) add(el('p', 'soft', `Not checked, because no field matches Shopify's ${from} schema: ${some(r.notShopify)}.`));
  if (r.commented.length) add(el('p', 'soft', `Skipped as commented out: ${some(r.commented)}.`));
  if (r.generated.length) add(el('p', 'soft', `Skipped as generated: ${r.generated.slice(0, 5).join(', ')}${r.generated.length > 5 ? ` and ${r.generated.length - 5} more` : ''}.`));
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
  const { files, tooLarge = [], generated = [] } = picked;
  const from = $('from').value, to = $('to').value;
  $('status').textContent = `Loading Shopify's ${from} and ${to} schemas`;
  try {
    const [pair, idempotent] = await Promise.all([loadPair(from, to, read), fetch('idempotent.json').then((r) => r.json())]);
    if (last !== picked || from !== $('from').value || to !== $('to').value) return;
    show({ ...scan(files, pair, idempotent, to), tooLarge, generated }, from, to);
    $('status').textContent = '';
  } catch (e) {
    $('status').textContent = e.message;
  }
}

async function readFiles(list) {
  const source = list.filter(({ path }) => SOURCE.test(path) && !IGNORED.test(path.slice(path.indexOf('/'))));
  const written = source.filter(({ path }) => !GENERATED.test(path));
  const small = written.filter(({ file }) => file.size < MAX);
  return {
    files: await Promise.all(small.map(async ({ path, file }) => ({ path, text: await file.text() }))),
    tooLarge: written.filter((f) => !small.includes(f)).map((f) => f.path),
    generated: source.filter((f) => !written.includes(f)).map((f) => f.path),
  };
}

async function entries(entry, prefix = '') {
  const path = prefix + entry.name;
  if (entry.isFile) return [{ path, file: await new Promise((ok, no) => entry.file(ok, no)) }];
  if (prefix && IGNORED.test(`${path}/`)) return [];
  const reader = entry.createReader(), all = [];
  for (;;) {
    const batch = await new Promise((ok, no) => reader.readEntries(ok, no));
    if (!batch.length) break;
    for (const child of batch) all.push(...await entries(child, `${path}/`));
  }
  return all;
}

$('pick').onclick = () => $('folder').click();
$('folder').onchange = async (e) => { await run(await readFiles([...e.target.files].map((file) => ({ path: file.webkitRelativePath, file })))); e.target.value = ''; };
$('check').onclick = () => { if ($('paste').value.trim()) run({ files: [{ path: 'pasted', text: $('paste').value }] }); else $('paste').focus(); };
$('sample').onclick = () => { $('paste').value = EXAMPLE; run({ files: [{ path: 'pasted', text: EXAMPLE }] }); };
$('drop').ondragover = (e) => { e.preventDefault(); $('drop').classList.add('over'); };
$('drop').ondragleave = () => $('drop').classList.remove('over');
$('drop').ondrop = async (e) => {
  e.preventDefault();
  $('drop').classList.remove('over');
  const roots = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry()).filter(Boolean);
  run(await readFiles((await Promise.all(roots.map((r) => entries(r)))).flat()));
};

let changes;
async function showChanges() {
  if (!$('all').open) return;
  changes ??= (await (await fetch('changes.json')).json()).changes;
  const from = $('from').value, to = $('to').value;
  $('changes').replaceChildren(...changes.filter((c) => c.from >= from && c.to <= to).map((c) => el('li', '', el('span', 'soft', `${c.to} ${APIS[c.api]} `), c.change)));
}
$('all').ontoggle = showChanges;
$('from').onchange = () => { fillTo($('to').value); showChanges(); if (last) run(last); };
$('to').onchange = () => { showChanges(); if (last) run(last); };
