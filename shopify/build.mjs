// Builds dist/: compact schemas from Shopify's own npm package, the list of breaking changes, and the page.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { buildClientSchema, findBreakingChanges } from 'graphql';
import { APIS, packageFor as source, VERSIONS } from './src/schemas.mjs';

const here = (p) => new URL(p, import.meta.url).pathname;
const FILE = { admin: 'admin', storefront: 'storefront-graphql', customer: 'customer' };
const packageFor = (v) => `@shopify/dev-mcp@${source(v).version}`;

// Only the schema files are needed, so the package is unpacked, not installed.
function unpack(pkg) {
  const dir = here(`.cache/${pkg.split('@').pop()}`);
  if (!existsSync(`${dir}/package`)) {
    mkdirSync(dir, { recursive: true });
    const tarball = execFileSync('npm', ['pack', pkg, '--silent', '--pack-destination', dir], { encoding: 'utf8' }).trim();
    execFileSync('tar', ['xzf', `${dir}/${tarball}`, '-C', dir]);
  }
  return `${dir}/package`;
}

rmSync(here('dist'), { recursive: true, force: true });
mkdirSync(here('dist/schemas'), { recursive: true });

function stripped(node) {
  if (Array.isArray(node)) return node.map(stripped);
  if (node === null || typeof node !== 'object') return node;
  return Object.fromEntries(Object.entries(node).filter(([k, v]) => k !== 'description' && !(k === 'isDeprecated' && v === false) && !(k === 'deprecationReason' && v === null)).map(([k, v]) => [k, stripped(v)]));
}

const schemas = {}, sources = {};
let idempotent;
for (const v of VERSIONS) for (const api of Object.keys(APIS)) {
  const root = unpack(packageFor(v));
  const file = ['dist/data', 'data'].map((d) => `${root}/${d}/${FILE[api]}_${v}.json.gz`).find(existsSync);
  if (!file) throw new Error(`${api} ${v} is missing from ${packageFor(v)}`);
  const json = JSON.parse(gunzipSync(readFileSync(file)));
  if (api === 'admin') {
    const mutations = (json.data || json).__schema.types.find((t) => t.name === 'Mutation').fields;
    const found = mutations.map((f) => [f.name, f.description?.match(/As of (?:version )?`?(\d{4}-\d\d)`?, the idempotency key is required/)?.[1]]).filter(([, since]) => since);
    // Mutations removed in a later version keep the rule from the version that still had them.
    idempotent = { ...idempotent, ...Object.fromEntries(found) };
  }
  const data = stripped(json.data || json);
  schemas[`${api}_${v}`] = buildClientSchema(data);
  sources[v] = packageFor(v);
  writeFileSync(here(`dist/schemas/${api}_${v}.json.gz`), gzipSync(JSON.stringify(data), { level: 9 }));
}

const changes = [];
for (const api of Object.keys(APIS)) for (let i = 1; i < VERSIONS.length; i++) {
  const [from, to] = [VERSIONS[i - 1], VERSIONS[i]];
  for (const c of findBreakingChanges(schemas[`${api}_${from}`], schemas[`${api}_${to}`])) changes.push({ api, from, to, type: c.type, change: c.description });
}
writeFileSync(here('dist/changes.json'), JSON.stringify({
  method: 'graphql-js findBreakingChanges between consecutive schemas shipped by Shopify in @shopify/dev-mcp',
  sources, count: changes.length, changes,
}, null, 1));

writeFileSync(here('dist/idempotent.json'), JSON.stringify(idempotent, null, 1));

await build({ entryPoints: [here('site/app.mjs')], bundle: true, minify: true, format: 'esm', outfile: here('dist/app.js'), define: { 'process.env.NODE_ENV': '"production"' } });
cpSync(here('site/index.html'), here('dist/index.html'));
writeFileSync(here('dist/.nojekyll'), '');
console.log(`${changes.length} breaking changes, ${Object.keys(idempotent).length} mutations that need a key, ${Object.keys(schemas).length} schemas`);
