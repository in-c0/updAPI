import { MUTATIONS, scan } from '../src/scan.mjs';

const $ = (id) => document.getElementById(id);
// Everything is read except what cannot hold an app's own queries. What is left out is named in the result.
const OTHER = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|psd|ttf|otf|woff2?|eot|mp[34]|mov|webm|wav|pdf|zip|t?gz|tar|jar|wasm|so|dll|exe|pyc|class|map|lock|css|scss|less|sqlite|db|md|mdx|markdown)$|(\.env(\.[^/]*)?|\.DS_Store)$/i;
const IGNORED = /(^|\/)(node_modules|vendor|dist|build|\.git|\.next|\.cache|venv|\.venv|coverage)(?=\/)/;
// Generated schema copies contain every name, not the app's own calls.
const GENERATED = /(\.min\.js|\.lock|-lock\.json|\.d\.ts|schema\.(json|graphql)|\.schema\.json|(^|\/)admin\.types\.ts)$/i;
const MAX = 2_000_000;

const EXAMPLE = `mutation Refund($input: RefundInput!) {
  refundCreate(input: $input) {
    userErrors { field message }
  }
}

mutation SetStock($input: InventorySetQuantitiesInput!, $key: String!) {
  inventorySetQuantities(input: $input) @idempotent(key: $key) {
    userErrors { field message }
  }
}`;

$('mutations').append(...MUTATIONS.flatMap((name, i) => [i ? ', ' : '', el('code', '', name)]), '.');

function el(tag, cls, ...kids) { const n = document.createElement(tag); if (cls) n.className = cls; n.append(...kids); return n; }
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const list = (items) => el('ol', '', ...items.map((x) => el('li', '', el('code', '', `${x.file}:${x.line}`), el('br'), el('code', 'soft', x.code))));

function show(r) {
  const out = $('out');
  const add = (...n) => out.append(...n);
  const title = el('h2', r.calls.length ? 'bad' : 'warn', r.calls.length ? `${count(r.calls.length, 'call')} written without an @idempotent key` : 'No call to list. This is not a pass.');
  title.tabIndex = -1;
  add(title, el('p', 'soft', `Read ${count(r.files, 'file')}.`));
  if (r.calls.length) add(list(r.calls));
  if (r.names.length) add(
    el('h2', '', 'Read these yourself'),
    el('p', '', `${count(r.names.length, 'other place has', 'other places have')} one of the 17 names. Some may have a key, and some may not be calls. This page does not say which.`),
    list(r.names),
  );
  else add(el('p', '', `None of the 17 names is written anywhere ${r.calls.length ? 'else ' : ''}in what was read.`));
  const left = [['Too large, over 2 MB', r.tooLarge], ['Your browser could not open', r.failed], ['Generated files', r.generated], ['Folders', r.folders], ['File types', r.other]].filter(([, l]) => l.length);
  if (left.length) add(el('h2', '', 'Left out, not read'), el('ul', '', ...left.map(([what, l]) => el('li', '', `${what}: ${l.slice(0, 8).join(', ')}${l.length > 8 ? ` and ${l.length - 8} more` : ''}`))));
  const b = el('button', '', 'Download result as JSON');
  b.onclick = () => {
    const a = el('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' }));
    a.download = 'shopify-idempotent.json'; a.click(); URL.revokeObjectURL(a.href);
  };
  add(el('div', 'row', b));
  title.scrollIntoView();
  title.focus({ preventScroll: true });
}

let last;
function run({ files, ...left }) {
  $('out').replaceChildren();
  show({ files: files.length, ...scan(files), tooLarge: [], failed: [], generated: [], folders: [], other: [], ...left });
  $('status').textContent = '';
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
    if (last === mine) run(picked);
  } catch (e) {
    if (last !== mine) return;
    $('status').textContent = `Nothing was checked. ${e.message}`;
  }
}

$('pick').onclick = () => $('folder').click();
$('folder').onchange = async (e) => { const all = [...e.target.files].map((file) => ({ path: file.webkitRelativePath, file })); e.target.value = ''; await pickFrom(() => all); };
$('check').onclick = () => { if ($('paste').value.trim()) { last = {}; run({ files: [{ path: 'pasted', text: $('paste').value }] }); } else $('paste').focus(); };
$('sample').onclick = () => { $('paste').value = EXAMPLE; last = {}; run({ files: [{ path: 'pasted', text: EXAMPLE }] }); };
$('drop').ondragover = (e) => { e.preventDefault(); $('drop').classList.add('over'); };
$('drop').ondragleave = () => $('drop').classList.remove('over');
$('drop').ondrop = (e) => {
  e.preventDefault();
  $('drop').classList.remove('over');
  const roots = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry()).filter(Boolean);
  pickFrom(async () => (await Promise.all(roots.map((r) => entries(r)))).flat());
};
