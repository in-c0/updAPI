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
  assert.equal(r.breaks.length, 1);
  assert.match(r.breaks[0].message, /compareQuantity/);
  assert.equal(r.breaks[0].line, 5);
  assert.match(r.breaks[0].reason, /changeFromQuantity/);
});

test('a removed input field sent through a variable is listed with where its name is used', () => {
  const r = run('stock.rb', `Q = <<~G
mutation Set($input: InventorySetQuantitiesInput!) { inventorySetQuantities(input: $input) @idempotent(key: "k") { userErrors { message } } }
G
run(Q, input: { ignoreCompareQuantity: true })`);
  assert.equal(r.breaks.length, 0);
  const v = r.values.find((x) => x.name === 'ignoreCompareQuantity');
  assert.deepEqual(v.uses, [{ file: 'stock.rb', line: 4 }]);
});

test('a removed mutation is reported', () => {
  const r = run('a.graphql', 'mutation M($input: InventorySetScheduledChangesInput!) { inventorySetScheduledChanges(input: $input) { userErrors { message } } }');
  assert.ok(r.breaks.some((b) => /inventorySetScheduledChanges/.test(b.message)));
});

test('a query that is valid in both versions reports nothing', () => {
  const r = run('shop.ts', 'const q = `#graphql\nquery Shop { shop { name myshopifyDomain } }`');
  assert.equal(r.checked, 1);
  assert.deepEqual([r.breaks, r.values, r.alreadyInvalid], [[], [], 0]);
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
  assert.deepEqual([r.checked, r.notShopify], [0, 1]);
});

test('ordinary code with the same keywords is not mistaken for GraphQL', () => {
  const r = run('x.js', 'function query(a) { return a }\nconst mutation = (x) => { go(x) }\nif (query) { fragment() }');
  assert.deepEqual([r.checked, r.unreadable.length], [0, 0]);
});

const REFUND = (directive) => `mutation R($input: RefundInput!) {\n  refundCreate(input: $input) ${directive} { userErrors { message } }\n}`;

test('a refund without an idempotency key is reported although the schema accepts it', () => {
  const r = run('refund.graphql', REFUND(''));
  assert.deepEqual(r.breaks.map((b) => [b.line, b.kind]), [[2, 'runtime']]);
});

test('a refund with a key, or with one that may be added at runtime, is not reported', () => {
  assert.deepEqual(run('refund.graphql', REFUND('@idempotent(key: "a")')).breaks, []);
  assert.deepEqual(run('refund.js', REFUND('${directive}')).breaks, []);
});

test('the key is not demanded for versions before Shopify required it', () => {
  assert.deepEqual(scanAll([{ path: 'refund.graphql', text: REFUND('') }], '2026-01').breaks, []);
});

test('Shopify names 17 mutations in its changelog and all are covered', () => {
  const named = 'refundCreate inventoryShipmentReceive inventoryAdjustQuantities inventoryMoveQuantities inventorySetQuantities inventorySetOnHandQuantities inventoryShipmentCreateInTransit inventoryShipmentCreate inventoryTransferCreate inventoryTransferCreateAsReadyToShip inventoryTransferDuplicate inventoryTransferSetItems inventorySetScheduledChanges inventoryActivate inventoryShipmentAddItems locationActivate locationDeactivate'.split(' ');
  assert.deepEqual(named.filter((n) => idempotent[n] !== '2026-04'), []);
});

test('an inventory adjustment that never mentions changeFromQuantity is listed', () => {
  const text = 'mutation A($input: InventoryAdjustQuantitiesInput!) { inventoryAdjustQuantities(input: $input) @idempotent(key: "k") { userErrors { message } } }';
  assert.ok(run('a.graphql', text).values.some((v) => v.name === 'changeFromQuantity'));
  assert.deepEqual(run('a.graphql', `${text}\n# changeFromQuantity: null`).values, []);
});
