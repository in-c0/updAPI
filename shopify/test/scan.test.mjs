import assert from 'node:assert/strict';
import test from 'node:test';
import { MUTATIONS, scan } from '../src/scan.mjs';

const run = (text, path = 'a.js') => scan([{ path, text }]);
const lines = (r) => r.calls.map((c) => c.line);
const refund = (directive = '', open = '{', close = '}') => `mutation R($input: RefundInput!) ${open}\n  refundCreate(input: $input) ${directive} ${open} userErrors ${open} message ${close} ${close}\n${close}`;
const KEY = '@idempotent(key: $key)';

// Ways a call is written in real code. `q` puts a mutation with this directive into them.
const esc = (s) => s.replace(/"/g, '\\"').replace(/\n/g, '\\n');
const HOSTS = {
  'a .graphql file': (d) => refund(d),
  'a template string': (d) => `const q = \`#graphql\n${refund(d)}\`;`,
  'an escaped string': (d) => `const q = "${esc(refund(d))}";`,
  'JSON': (d) => `{"query":"${esc(refund(d))}"}`,
  'a PHP string': (d) => `$q = "${refund(d).replace(/\$/g, '\\$')}";`,
  'a Python f-string': (d) => `q = f"""${refund(d, '{{', '}}')}"""`,
  'a name that is filled in': (d) => `\`${refund(d).replace(' R(', ' R${n}(')}\``,
  'a fragment on Mutation': (d) => `mutation { ...F }\nfragment F on Mutation { refundCreate(input: $i) ${d} { userErrors { message } } }`,
  'a bulk operation': (d) => `mutation { bulkOperationRunMutation(mutation: "${refund(d).replace(/\n/g, ' ')}", stagedUploadPath: "x") { userErrors { message } } }`,
  'an argument that is filled in': (d) => `\`mutation { refundCreate(input: {orderId: "\${id}", note: \${note}}) ${d} { userErrors { message } } }\``,
};
for (const [what, host] of Object.entries(HOSTS)) test(`${what}: listed without a key, not listed with one`, () => {
  assert.equal(run(host('')).calls.length, 1);
  const keyed = run(host(KEY));
  assert.deepEqual([keyed.calls.length, keyed.names.length], [0, 1]);
});

// Each may add a key in a way this cannot read, so it must not be called a missing key.
const UNSURE = {
  'a filled-in directive': `\`${refund('${directive}')}\``,
  'a filled-in directive with braces in it': `\`${refund('${on ? `@idempotent(key: "${id}")` : ""}')}\``,
  'a filled-in directive over two lines': `\`${refund('${\n  directive\n}')}\``,
  'a Ruby directive': `<<~GQL\n${refund('#{directive}')}\nGQL`,
  'an f-string directive': `f"""${refund('{directive}', '{{', '}}')}"""`,
  'a %s directive': `"""${refund('%s')}""" % d`,
  'a PHP directive': `"${refund('$directive')}"`,
  'a PHP directive in braces': `"${refund('{$directive}')}"`,
  'a Handlebars directive': refund('{{ directive }}'),
  'filled-in key arguments': `\`${refund('@idempotent${keyArgs}')}\``,
  'a filled-in directive name': `\`${refund('@${DIRECTIVE}(key: $k)')}\``,
  'part of a directive name filled in': `\`${refund('@idem${rest}(key: $k)')}\``,
  'a Ruby directive name': `<<~GQL\n${refund('@#{d}')}\nGQL`,
  'PHP key arguments': `"${refund('@idempotent{$args}')}"`,
  'a PHP directive name': `"${refund('@{$d}')}"`,
  'f-string key arguments': `f"""${refund('@idempotent{args}', '{{', '}}')}"""`,
  'an f-string directive name': `f"""${refund('@{d}(key: $k)', '{{', '}}')}"""`,
  'a whole selection in double braces': 'mutation { refundCreate(input: $i) {{rest}} }',
  'a C# raw string': `$$"""\n${refund('{{directive}}')}\n"""`,
  'a C# raw string with key arguments': `$$"""\n${refund('@idempotent{{args}}')}\n"""`,
  'a placeholder word': `"${refund('__DIRECTIVE__')}".replace("__DIRECTIVE__", d)`,
  'a joined directive': 'const q = "mutation { refundCreate(input: $i) " + d + " { userErrors { message } } }";',
  'a joined directive in single quotes': "const q = 'mutation { refundCreate(input: $i) ' + d + ' { userErrors { message } } }';",
  'a selection that is filled in': '`mutation { refundCreate(input: $i) ${rest} }`',
  'filled-in arguments': '`mutation { refundCreate${args} { userErrors { message } } }`',
  'a longer name': '`mutation { refundCreate${suffix}(input: $i) { userErrors { message } } }`',
  'a comment that swallows the rest': `"mutation { refundCreate(input: $i) # once\\n ${KEY} { userErrors { message } } }"`,
  'a line comment': `// ${refund().replace(/\n/g, ' ')}`,
  'a block comment': `/*\n${refund()}\n*/`,
  'a method with the same name': 'class A { async refundCreate(input) { return send(input) } }',
  'a query builder': 'client.mutation({ refundCreate: { __args: { input }, userErrors: { message: true } } })',
  'a builder without arguments': 'mutation({ operation: "refundCreate", fields: ["id"] })',
  'a Python builder': 'op.refund_create(); ds.Mutation.refundCreate(input=i).select(ds.RefundCreatePayload.refund)',
  'a schema': 'type Mutation { refundCreate(input: RefundInput!): RefundCreatePayload }',
  'a piece without its mutation': '`refundCreate(input: $i) { userErrors { message } }`',
};
for (const [what, text] of Object.entries(UNSURE)) test(`${what} goes to the places to read`, () => {
  const r = run(text);
  assert.equal(r.calls.length, 0);
  assert.ok(r.names.length);
});

test('every place a name is written is in the result once, whatever is around it', () => {
  // Same pieces in random order, so most of it is broken GraphQL and broken code.
  const PIECES = ['mutation ', 'mutation A', '($i: X)', '{', '}', '{{', '}}', '(', ')', '(input: $i)', ' refundCreate', 'refundCreate', 'inventoryShipmentCreate', 'inventoryShipmentCreateInTransit', KEY, '${d}', '#{d}', '{d}', '${', '#', '"', '\\"', '`', "'", '\n', '\\n', ' userErrors { id } ', ' + d + ', '/*', '*/', '//', 'fragment F on Mutation '];
  let seed = 7;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 20_000; i++) {
    const text = Array.from({ length: 4 + random(20) }, () => PIECES[random(PIECES.length)]).join('');
    const r = run(text);
    const written = [...text.matchAll(/refundCreate(?!\w)|inventoryShipmentCreate(InTransit)?(?!\w)/g)].length;
    assert.equal(r.calls.length + r.names.length, written, text);
  }
});

test('the line and the code of a call are those in the file', () => {
  const r = run(`// one\n\nconst q = \`\${\n A\n}\`;\nconst p = \`${refund()}\`;`);
  assert.deepEqual(lines(r), [7]);
  assert.match(r.calls[0].code, /^refundCreate\(input: \$input\)/);
  assert.equal(run('x'.repeat(5000) + `\`${refund().replace(/\n/g, ' ')}\``).calls[0].code.length <= 160, true);
});

test('two calls in one mutation are told apart', () => {
  const r = run(`mutation { a: refundCreate(input: $i) ${KEY} { refund { id } } b: refundCreate(input: $i) { refund { id } } }`);
  assert.deepEqual([r.calls.length, r.names.length], [1, 1]);
  assert.match(r.calls[0].code, /b: refundCreate/);
});

test('a query with a filled-in number is not reported', () => {
  assert.deepEqual(run('`query { orders(first: ${n}) { nodes { id } } }`'), { calls: [], names: [] });
});

test('each of the 17 mutations is found', () => {
  assert.equal(MUTATIONS.length, 17);
  for (const name of MUTATIONS) assert.deepEqual(run(`mutation { ${name}(id: "1") { userErrors { message } } }`).calls.map((c) => c.name), [name]);
});
