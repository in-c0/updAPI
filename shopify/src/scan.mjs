import {
  getNamedType, isInputObjectType, isRequiredInputField, isEnumType, Kind, specifiedRules, typeFromAST,
  validate, visit,
} from 'graphql';
import { extract, isCommented, lineAt } from './extract.mjs';
import { FROM_QUANTITY, runtimeRules } from './runtime-rules.mjs';

const SKIP = new Set([
  'KnownFragmentNamesRule', 'NoUnusedFragmentsRule', 'NoUnusedVariablesRule',
  'UniqueOperationNamesRule', 'LoneAnonymousOperationRule', 'UniqueFragmentNamesRule',
]);
const RULES = specifiedRules.filter((r) => !SKIP.has(r.name));
const VERSION = /(?<![\d-])20\d\d-(?:01|04|07|10)(?![\d-])/g;

/** Root field names, looking inside inline fragments and the fragments the operation spreads. */
function rootFields(parts) {
  const byName = new Map(parts.slice(1).map((p) => [p.def.name.value, p.def]));
  const seen = new Set();
  const names = (set) => set.selections.flatMap((s) => {
    if (s.kind === Kind.FIELD) return [s.name.value];
    if (s.kind === Kind.INLINE_FRAGMENT) return names(s.selectionSet);
    const def = byName.get(s.name.value);
    if (!def || seen.has(def)) return [];
    seen.add(def);
    return names(def.selectionSet);
  });
  return names(parts[0].def.selectionSet);
}

function missingFragments(parts) {
  const known = new Set(parts.map((p) => p.def.name?.value)), missing = new Set();
  for (const p of parts) visit(p.def, { FragmentSpread(n) { if (!known.has(n.name.value)) missing.add(n.name.value); } });
  return [...missing];
}

function withFragments(block, fragments) {
  const picked = new Map();
  const walk = (def) => visit(def, {
    FragmentSpread(node) {
      const name = node.name.value;
      if (picked.has(name)) return;
      const options = fragments.get(name);
      if (!options) return;
      const found = options.find((f) => f.file === block.file) || options[0];
      picked.set(name, found);
      walk(found.def);
    },
  });
  walk(block.def);
  return [block, ...picked.values()];
}

function errorsIn(schema, parts) {
  const document = { kind: Kind.DOCUMENT, definitions: parts.map((p) => p.def) };
  const owner = new Map(parts.map((p) => [p.def.loc.source, p]));
  return validate(schema, document, RULES, { maxErrors: 500 }).map((e) => {
    const node = e.nodes?.[0];
    const part = owner.get(node?.loc?.source) || parts[0];
    const line = part.line + (node?.loc ? node.loc.startToken.line - 1 : 0);
    return { file: part.file, line, message: e.message };
  });
}

/** Shopify's own note on what replaces a removed field, when the older schema carries one. */
function replacement(schema, message) {
  const [, field, type] = message.match(/^(?:Field|Cannot query field) "(\w+)" (?:is not defined by|on) type "(\w+)"/) || [];
  return schema.getType(type || '')?.getFields?.()[field]?.deprecationReason || null;
}

/** Input types reachable from a variable whose accepted values got narrower in the target version. */
function narrowedInputs(type, target, seen = new Set(), out = []) {
  const from = getNamedType(type);
  if (seen.has(from.name)) return out;
  seen.add(from.name);
  const to = target.getType(from.name);
  if (isEnumType(from) && isEnumType(to)) {
    for (const v of from.getValues()) if (!to.getValue(v.name)) out.push({ at: `${from.name}.${v.name}`, name: v.name, kind: 'enum value removed', reason: v.deprecationReason ? `Shopify: ${v.deprecationReason}` : null });
  }
  if (!isInputObjectType(from) || !isInputObjectType(to)) return out;
  const next = to.getFields();
  for (const f of Object.values(from.getFields())) {
    if (!next[f.name]) out.push({ at: `${from.name}.${f.name}`, name: f.name, kind: 'input field removed', reason: f.deprecationReason ? `Shopify: ${f.deprecationReason}` : null });
    else if (isRequiredInputField(next[f.name]) && !isRequiredInputField(f)) out.push({ at: `${from.name}.${f.name}`, name: f.name, kind: 'input field now required', reason: null });
    narrowedInputs(f.type, target, seen, out);
  }
  for (const f of Object.values(next)) {
    if (!from.getFields()[f.name] && isRequiredInputField(f)) out.push({ at: `${from.name}.${f.name}`, name: f.name, kind: 'new required input field', reason: null });
  }
  return out;
}

/**
 * files: [{ path, text }]
 * schemas: { admin: { from, to }, storefront: { from, to }, customer: { from, to } }
 * idempotent: { mutation name: first version that requires a key }, built from Shopify's own descriptions
 *
 * `clear` is true only when every Shopify call found was read in full and nothing was reported.
 */
export function scan(files, schemas, idempotent, to) {
  const blocks = [], unread = [], commented = [], pins = [], ranges = new Map();
  for (const { path, text } of files) {
    const found = extract(path, text);
    blocks.push(...found.blocks);
    unread.push(...found.unread);
    commented.push(...found.commented);
    ranges.set(path, found.ranges);
    text.split('\n').forEach((l, i) => {
      if (l.length < 2000) for (const v of l.match(VERSION) || []) pins.push({ file: path, line: i + 1, version: v });
    });
  }

  const isRoot = (name) => Object.values(schemas).some((s) => s.from.getQueryType().getFields()[name]);
  unread.splice(0, unread.length, ...unread.filter((u) => !u.root || isRoot(u.root)));

  const cache = new Map();
  const uses = (name) => {
    if (!cache.has(name)) {
      const word = new RegExp(`(?<!\\w)${name}(?!\\w)`, 'g');
      const hits = files.flatMap(({ path, text }) => [...text.matchAll(word)].filter((m) => !isCommented(text, m.index)).map((m) => ({ file: path, line: lineAt(text, m.index) })));
      cache.set(name, [...new Map(hits.map((h) => [`${h.file}:${h.line}`, h])).values()]);
    }
    return cache.get(name);
  };

  // A mutation with a rule, written somewhere no query could be read, must not pass unseen.
  for (const name of new Set([...Object.keys(idempotent), ...Object.keys(FROM_QUANTITY)])) {
    // The second form is a query builder: `refundCreate: { __args: ... }` or `refundCreate: [{ ... }, ...]`.
    const call = new RegExp(`(?<![\\w.])${name}(?:\\s*\\(|["']?\\s*:\\s*(?:\\[|\\{\\s*["']?__))`, 'g');
    for (const { path, text } of files) for (const m of text.matchAll(call)) {
      if (ranges.get(path).some(([a, b]) => m.index >= a && m.index < b) || isCommented(text, m.index)) continue;
      if (/\b(function|def|async|func|fn)\s+$/.test(text.slice(Math.max(0, m.index - 20), m.index))) continue;
      unread.push({ file: path, line: lineAt(text, m.index), why: `outside any query that could be read: ${name}` });
    }
  }

  const fragments = new Map();
  for (const b of blocks) if (b.def.kind === Kind.FRAGMENT_DEFINITION) {
    const name = b.def.name.value;
    fragments.set(name, [...(fragments.get(name) || []), b]);
  }

  const breaks = new Map(), values = new Map(), notShopify = [], alreadyInvalid = [];
  let checked = 0;
  for (const b of blocks) {
    const operation = b.def.name?.value || '(unnamed)';
    const rules = runtimeRules(b, idempotent, schemas.admin.from, to, uses);
    for (const e of rules.breaks) breaks.set(`${e.file}:${e.line}:${e.message}`, { ...e, api: 'admin', operation });
    for (const e of rules.checks) values.set(`${e.file}:${e.line}:${e.at}`, { ...e, api: 'admin', operation });
    unread.push(...rules.unread);
    if (b.def.kind !== Kind.OPERATION_DEFINITION) continue;

    const parts = withFragments(b, fragments);
    const missing = missingFragments(parts);
    const options = Object.entries(schemas)
      .filter(([, s]) => {
        const known = s.from.getRootType(b.def.operation)?.getFields() || {};
        return rootFields(parts).some((f) => known[f]);
      })
      .map(([api, s]) => ({ api, s, before: errorsIn(s.from, parts) }))
      .sort((x, y) => x.before.length - y.before.length);
    if (options.length || !rootFields(parts).length) {
      for (const name of missing) unread.push({ file: b.file, line: b.line, why: `the fragment ${name} was not found in these files` });
    }
    if (!options.length && b.short) continue;
    if (!options.length) { notShopify.push({ file: b.file, line: b.line }); continue; }
    checked++;
    const { api, s, before } = options[0];
    if (before.length) alreadyInvalid.push({ file: b.file, line: b.line, message: before[0].message });
    const old = new Set(before.map((e) => e.message));
    for (const e of errorsIn(s.to, parts)) {
      if (!old.has(e.message)) breaks.set(`${e.file}:${e.line}:${e.message}`, { ...e, kind: 'schema', reason: replacement(s.from, e.message), api, operation });
    }
    for (const v of b.def.variableDefinitions || []) {
      const type = typeFromAST(s.from, v.type);
      if (!type) continue;
      for (const n of narrowedInputs(type, s.to)) {
        values.set(`${b.file}:${b.line}:${n.at}`, { file: b.file, line: b.line, api, operation, at: n.at, text: `$${v.variable.name.value} accepts ${n.at}: ${n.kind}.`, reason: n.reason, uses: uses(n.name) });
      }
    }
  }
  const dedupe = (list) => [...new Map(list.map((x) => [`${x.file}:${x.line}:${x.why}`, x])).values()];
  const result = { files: files.length, checked, notShopify, alreadyInvalid, unread: dedupe(unread), commented, pins, breaks: [...breaks.values()], values: [...values.values()] };
  result.clear = checked > 0 && ![result.breaks, result.values, result.unread, alreadyInvalid].some((l) => l.length);
  return result;
}
