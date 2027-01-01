import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { scan } from '../src/scan.mjs';
import { loadPair } from '../src/schemas.mjs';

const read = async (api, v) => JSON.parse(gunzipSync(readFileSync(new URL(`../dist/schemas/${api}_${v}.json.gz`, import.meta.url))));
const pair = await loadPair('2026-01', '2026-10', read);
const idempotent = JSON.parse(readFileSync(new URL('../dist/idempotent.json', import.meta.url)));
const scanAll = (files, to = '2026-10') => scan(files, pair, idempotent, to);
const run = (path, text) => scanAll([{ path, text }]);

test('a removed input field written inline is reported at its own line', () => {
  const r = run('stock.py', `import x
Q = """
mutation {
  inventorySetQuantities(input: {name: "available", reason: "correction",
    quantities: [{inventoryItemId: "1", locationId: "2", quantity: 5, compareQuantity: 4}]
  }) @idempotent(key: "k") { userErrors { message } }
}
"""`);
  const removed = r.breaks.filter((b) => /compareQuantity/.test(b.message));
  assert.deepEqual(removed.map((b) => b.line), [5]);
  assert.match(removed[0].reason, /changeFromQuantity/);
});

test('a removed input field sent through a variable is listed with where its name is used', () => {
  const r = run('stock.rb', `Q = <<~G
mutation Set($input: InventorySetQuantitiesInput!) { inventorySetQuantities(input: $input) @idempotent(key: "k") { userErrors { message } } }
G
run(Q, input: { ignoreCompareQuantity: true })`);
  assert.equal(r.breaks.length, 0);
  const v = r.values.find((x) => /ignoreCompareQuantity/.test(x.text));
  assert.deepEqual(v.uses, [{ file: 'stock.rb', line: 4 }]);
});

test('a removed mutation is reported', () => {
  const r = run('a.graphql', 'mutation M($input: InventorySetScheduledChangesInput!) { inventorySetScheduledChanges(input: $input) { userErrors { message } } }');
  assert.ok(r.breaks.some((b) => /inventorySetScheduledChanges/.test(b.message)));
});

test('a query that is valid in both versions reports nothing', () => {
  const r = run('shop.ts', 'const q = `#graphql\nquery Shop { shop { name myshopifyDomain } }`');
  assert.equal(r.checked, 1);
  assert.equal(r.clear, true);
});

test('an error in a fragment from another file is reported at the fragment', () => {
  const r = scanAll([
    { path: 'q.js', text: 'const q = `query P { deliveryProfiles(first: 1) { nodes { ...Profile } } } ${PROFILE}`' },
    { path: 'f.js', text: 'export const PROFILE = `\nfragment Profile on DeliveryProfile {\n  id\n  legacyMode\n}`' },
  ]);
  assert.deepEqual(r.breaks.map((b) => [b.file, b.line]), [['f.js', 4]]);
});

test('interpolation and f-string braces do not hide a break', () => {
  assert.equal(run('a.js', 'gql`query A { deliveryProfiles(first: 1) { nodes { id ${EXTRA} legacyMode } } }`').breaks.length, 1);
  assert.equal(run('a.py', 'f"""query A {{ deliveryProfiles(first: 1) {{ nodes {{ legacyMode }} }} }}"""').breaks.length, 1);
});

test('GraphQL for another service is not judged', () => {
  const r = run('gh.js', 'gql`query Repo { repository(owner: "a", name: "b") { id } }`');
  assert.deepEqual([r.checked, r.notShopify.length], [0, 1]);
});

test('ordinary code with the same keywords is not mistaken for GraphQL', () => {
  const r = run('x.js', 'function query(a) { return a }\nconst mutation = (x) => { go(x) }\nif (query) { fragment() }');
  assert.deepEqual([r.checked, r.unread.length], [0, 0]);
});

const REFUND = (directive) => `mutation R($input: RefundInput!) {\n  refundCreate(input: $input) ${directive} { userErrors { message } }\n}`;
const SHOP = 'query Shop { shop { name } }\n';

test('a refund without an idempotency key is a problem although validation accepts it', () => {
  const r = run('refund.graphql', REFUND(''));
  assert.deepEqual(r.breaks.map((b) => [b.line, b.kind]), [[2, 'runtime']]);
});

test('a key that is missing or empty is a problem, a real one is not', () => {
  assert.equal(run('a.graphql', REFUND('@idempotent')).breaks.length, 1);
  assert.equal(run('a.graphql', REFUND('@idempotent(key: "")')).breaks.length, 1);
  assert.equal(run('a.graphql', REFUND('@idempotent(key: "a")')).clear, true);
});

test('a directive filled in at runtime is not called a problem and not called clear', () => {
  const r = run('refund.js', REFUND('${directive}'));
  assert.deepEqual(r.breaks, []);
  assert.equal(r.clear, false);
});

test('an interpolation elsewhere in the query does not hide a missing key', () => {
  const r = run('a.js', 'gql`mutation { refundCreate(input: $i) { refund { refundLineItems(first: 1) { ${LINES} { id } } } } }`');
  assert.equal(r.breaks.length, 1);
});

test('on 2026-04, where Shopify\'s sources disagree, a missing key is listed to check', () => {
  const r = scanAll([{ path: 'refund.graphql', text: REFUND('') }], '2026-04');
  assert.deepEqual(r.breaks, []);
  assert.match(r.values[0].text, /2026-04.*2026-07/);
  assert.equal(scanAll([{ path: 'refund.graphql', text: REFUND('') }], '2026-01').clear, true);
});

test('Shopify names 17 mutations in its changelog and all are covered', () => {
  const named = 'refundCreate inventoryShipmentReceive inventoryAdjustQuantities inventoryMoveQuantities inventorySetQuantities inventorySetOnHandQuantities inventoryShipmentCreateInTransit inventoryShipmentCreate inventoryTransferCreate inventoryTransferCreateAsReadyToShip inventoryTransferDuplicate inventoryTransferSetItems inventorySetScheduledChanges inventoryActivate inventoryShipmentAddItems locationActivate locationDeactivate'.split(' ');
  assert.deepEqual(named.filter((n) => idempotent[n] !== '2026-04'), []);
});

// Each of these sits next to a valid query and once produced an all-clear.
for (const [what, path, text] of [
  ['a parenthesis in a comment', 'a.graphql', 'mutation R($input: RefundInput!) {\n  # 1) refund the order\n  refundCreate(input: $input) { userErrors { message } }\n}'],
  ['a parenthesis in a string', 'a.graphql', 'mutation { refundCreate(input: {orderId: "1", note: "a) b"}) { userErrors { message } } }'],
  ['an interpolated operation name', 'a.js', 'const q = `mutation Refund${s}($input: RefundInput!) { refundCreate(input: $input) { userErrors { message } } }`'],
  ['a fragment on Mutation', 'a.graphql', 'mutation R($input: RefundInput!) { ...F }\nfragment F on Mutation { refundCreate(input: $input) { userErrors { message } } }'],
]) test(`a refund with no key is a problem despite ${what}`, () => {
  const r = run(path, SHOP + text);
  assert.equal(r.breaks.length, 1);
  assert.match(r.breaks[0].message, /refundCreate/);
});

for (const [what, path, text] of [
  ['a %s placeholder', 'a.py', 'Q = "mutation { refundCreate(input: %s) { userErrors { message } } }" % x'],
  ['a %s operation name', 'a.py', 'Q = "mutation %s { refundCreate(input: $i) { userErrors { message } } }" % x'],
  ['string concatenation', 'a.js', 'const q = "mutation { refundCreate(" + args + ") { userErrors { message } } }"'],
  ['concatenation that splits the operation', 'a.js', 'const q = "mutation {" + "refundCreate(input: $i)" + "{ userErrors { message } } }"'],
  ['a body with no keyword', 'a.js', 'const body = `refundCreate(input: $i) { userErrors { message } }`'],
  ['a block that never closes', 'a.js', 'const q = "mutation { refundCreate(input: $i) {" + rest'],
]) test(`${what} is never an all-clear`, () => {
  const r = run(path, SHOP + text);
  assert.equal(r.checked >= 1, true);
  assert.equal(r.clear, false);
  assert.ok(r.unread.length);
});

test('a fragment that is not in the files is never an all-clear', () => {
  const r = run('a.graphql', 'query { shop { ...Elsewhere } }');
  assert.match(r.unread[0].why, /Elsewhere/);
  assert.equal(r.clear, false);
});

test('commented-out mutations are skipped and counted', () => {
  for (const text of ['// mutation { refundCreate(input: $i) { userErrors { message } } }', '/*\nmutation {\n refundCreate(input: $i) { userErrors { message } }\n}\n*/', '# mutation { refundCreate(input: $i) { userErrors { message } } }']) {
    const r = run('a.js', `${SHOP}${text}`);
    assert.deepEqual([r.breaks.length, r.unread.length, r.commented.length], [0, 0, 1], text);
  }
});

test('a glob does not turn the rest of the file into a comment', () => {
  assert.equal(run('a.js', `const g = "src/**/*.ts";\n${REFUND('')}`).breaks.length, 1);
});

const ADJUST = 'mutation A($input: InventoryAdjustQuantitiesInput!) { inventoryAdjustQuantities(input: $input) @idempotent(key: "k") { userErrors { message } } }';
test('changeFromQuantity in a variable is always listed, and a TODO does not count as using it', () => {
  const r = run('a.js', `gql\`${ADJUST}\`\n// TODO changeFromQuantity`);
  const v = r.values.find((x) => /changeFromQuantity/.test(x.text));
  assert.deepEqual(v.uses, []);
  assert.equal(run('a.js', `gql\`${ADJUST}\`\nsend({ changeFromQuantity: null })`).values[0].uses.length, 1);
});

const INLINE = (extra) => `mutation { inventoryAdjustQuantities(input: {name: "available", reason: "correction", changes: [{delta: 1, inventoryItemId: "1", locationId: "2"${extra}}]}) @idempotent(key: "k") { userErrors { message } } }`;
test('changeFromQuantity left out of a written-out value is a problem', () => {
  assert.equal(run('a.graphql', INLINE('')).breaks.length, 1);
  assert.equal(run('a.graphql', INLINE(', changeFromQuantity: null')).clear, true);
});

test('productVariantsBulkUpdate is covered when the app adjusts stock with it', () => {
  const inline = (extra) => `mutation { productVariantsBulkUpdate(productId: "1", variants: [{id: "2", quantityAdjustments: [{locationId: "3", adjustment: 1${extra}}]}]) { userErrors { message } } }`;
  assert.equal(run('a.graphql', inline('')).breaks.length, 1);
  assert.equal(run('a.graphql', inline(', changeFromQuantity: 4')).breaks.length, 0);
  const bulk = 'mutation B($v: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: "1", variants: $v) { userErrors { message } } }';
  assert.equal(run('a.js', `gql\`${bulk}\`\nsend({ quantityAdjustments: [] })`).values.length, 1);
  assert.equal(run('a.js', `gql\`${bulk}\``).clear, true);
});

const NO_KEY = 'mutation R($i: RefundInput!) { refundCreate(input: $i) { userErrors { message } } }';

test('a finished comment or a private field before a query does not hide it', () => {
  for (const before of ['/* GraphQL */ `', 'x;\n/* refund */ const q = `', 'class A {\n  #refund = `']) {
    assert.equal(run('a.js', `${before}${NO_KEY}\``).breaks.length, 1, before);
  }
  assert.equal(run('a.js', `/* old\n${NO_KEY} */`).commented.length, 1);
});

test('a query without a keyword is checked', () => {
  const r = run('a.js', `${SHOP}const q = \`#graphql\n{ deliveryProfiles(first: 1) { nodes { legacyMode } } }\``);
  assert.deepEqual(r.breaks.map((b) => b.line), [3]);
  assert.equal(run('a.graphql', '# list\n{\n  shop { name }\n}').clear, true);
  assert.equal(run('a.rb', 'Q = <<~GQL\n  {\n    deliveryProfiles(first: 1) { nodes { legacyMode } }\n  }\nGQL').breaks.length, 1);
  assert.equal(run('a.js', `${SHOP}const q = "{ shop(" + x + "{ name } }"`).clear, false);
});

test('other text that starts with a brace is not reported', () => {
  const r = run('a.js', `${SHOP}const css = '{ color { red } }'; const f = "a" + '{ thing(' ; if (x === 'y') { call(1) }`);
  assert.equal(r.clear, true);
  assert.equal(r.notShopify.length, 0);
});

test('a mutation sent as text inside a bulk operation is checked', () => {
  const r = run('bulk.graphql', `mutation {\n  bulkOperationRunMutation(\n    mutation: "${NO_KEY}", stagedUploadPath: "x") { userErrors { message } }\n}`);
  assert.deepEqual(r.breaks.map((b) => [b.line, /refundCreate/.test(b.message)]), [[3, true]]);
});

test('a mutation written with a query builder is listed, a response type is not', () => {
  assert.equal(run('a.ts', `${SHOP}client.mutation({ refundCreate: { __args: { input }, userErrors: { message: true } } })`).clear, false);
  assert.equal(run('a.ts', `${SHOP}type R = { refundCreate: { userErrors: { message: string }[] } }`).clear, true);
});

test('a key filled in at runtime inside quotes counts as a key', () => {
  const keyed = (key) => run('a.js', `const q = \`${REFUND(`@idempotent(key: "${key}")`)}\``).breaks.length;
  assert.equal(keyed('${id}'), 0);
  assert.equal(keyed('  '), 1);
});

// Every way of writing a query that an earlier version passed over. Each holds a call that breaks.
const LEGACY = 'deliveryProfiles(first: 1) { nodes { legacyMode } }';
const DOUBLED = LEGACY.replace(/[{}]/g, '$&$&');
const BROKEN = {
  'an escaped line break before the keyword': `q = "\\nquery { ${LEGACY} }"`,
  'JSON with an escaped line break': `{"query":"fragment F on Shop { name }\\nquery A { ${LEGACY} }"}`,
  'an f-string with a filled-in name': `q = f"query {op} {{ ${DOUBLED} }}"`,
  'an f-string with filled-in variables': `q = f"query A({vars}) {{ ${DOUBLED} }}"`,
  'variables joined in': `q = "query A(" + vars + ") { ${LEGACY} }"`,
  'a comment after the name': `q = \`query A # list\n{ ${LEGACY} }\``,
  'a filled-in fragment before a bare query': `q = \`\${F}\n{ ${LEGACY} }\``,
  'a fragment before a bare query': `q = \`fragment F on Shop { name }\n{ ${LEGACY} }\``,
  'a private method': `class A {\n  #refund(i) { return this.gql(\`${NO_KEY}\`) }\n}`,
  'a typed private field': `class A {\n  #refund: string = \`${NO_KEY}\`;\n}`,
  'a generator method': `class A {\n  *refund(i) { yield gql(\`${NO_KEY}\`) }\n}`,
  'code after the end of a block comment': `/*\n doc\n */ const q = \`${NO_KEY}\``,
  'a PHP attribute': `#[Pure] function q() { return '${NO_KEY}'; }`,
  'a line-comment prefix': `// ${NO_KEY}`,
  'a comment prefix on every line': `# query A {\n#   ${LEGACY}\n# }`,
  'a selection kept as text': `const fields = \`${LEGACY}\``,
  'a piece with no root field': 'const fields = `id nodes { legacyMode }`',
  'a fragment nothing uses': '`fragment P on DeliveryProfile { id legacyMode }`',
  'a typed query builder': 'client.query({ deliveryProfiles: [{ first: 1 }, { nodes: { legacyMode: true } }] })',
  'a compiled document': '{"kind":"Document","definitions":[{"kind":"Field","name":{"kind":"Name","value":"refundCreate"}}]}',
};
for (const [what, text] of Object.entries(BROKEN)) test(`${what} is never an all-clear`, () => {
  const r = run('a.js', `const a = \`${SHOP}\`;\n${text}`);
  assert.equal(r.clear, false);
  assert.ok(r.breaks.length || r.unread.length || r.commented.length);
});

test('code that only mentions the same names is clear', () => {
  for (const text of [
    'class A {\n  async refundCreate(input) { return this.send(input) }\n}\nawait api.refundCreate(input);\nrefundCreate({ id });',
    'function f() { return { id, name } }\nconst products = [{ id: 1 }, { id: 2 }];\nfor (const node of nodes) { go(node) }',
    'log("query failed (" + code + ")"); log("call refundCreate(input) to refund")',
  ]) assert.equal(run('a.js', `const a = \`${SHOP}\`;\n${text}`).clear, true, text);
});

test('two different fragments with one name are never guessed between', () => {
  const r = scanAll([
    { path: 'a.js', text: '`fragment P on DeliveryProfile { id }`' },
    { path: 'b.js', text: '`fragment P on DeliveryProfile { id legacyMode }`' },
    { path: 'c.js', text: 'import { P } from "./b"; `query B { deliveryProfiles(first: 1) { nodes { ...P } } }`' },
  ]);
  assert.deepEqual(r.breaks.map((b) => b.file), ['b.js']);
  assert.match(r.unread[0].why, /different fragments named P/);
});

test('a field in neither schema is never an all-clear', async () => {
  const late = await loadPair('2026-07', '2026-10', read);
  const r = scan([{ path: 'a.js', text: `\`${SHOP}\`; \`mutation A($i: InventorySetScheduledChangesInput!) { inventorySetScheduledChanges(input: $i) @idempotent(key: "k") { userErrors { message } } }\`` }], late, idempotent, '2026-10');
  assert.deepEqual([r.clear, r.notShopify.length], [false, 1]);
});

test('a field that returns something else is listed', () => {
  const date = run('a.graphql', 'query A { shop { shopPolicies { createdAt } } }');
  assert.match(date.values[0].text, /ShopPolicy\.createdAt changes type from Date! to DateTime!/);
  assert.equal(date.clear, false);
  assert.match(run('a.graphql', 'mutation A { fulfillmentOrderCancel(id: "1") { userErrors { field message } } }').values[0].text, /userErrors changes type/);
});

test('an enum that returns fewer values is listed', async () => {
  const next = await loadPair('2026-10', '2027-01', read);
  const r = scan([{ path: 'a.graphql', text: 'query B { metaobjectDefinitions(first: 1) { nodes { access { admin } } } }' }], next, idempotent, '2027-01');
  assert.match(r.values[0].text, /no longer returns/);
});
