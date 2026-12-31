import {
  getNamedType, isInputObjectType, isRequiredInputField, isEnumType, Kind, specifiedRules, typeFromAST,
  validate, visit,
} from 'graphql';
import { idempotencyBreaks, missingFromQuantity } from './runtime-rules.mjs';
import { extract } from './extract.mjs';

const SKIP = new Set([
  'KnownFragmentNamesRule', 'NoUnusedFragmentsRule', 'NoUnusedVariablesRule',
  'UniqueOperationNamesRule', 'LoneAnonymousOperationRule', 'UniqueFragmentNamesRule',
]);
const RULES = specifiedRules.filter((r) => !SKIP.has(r.name));
const VERSION = /(?<![\d-])20\d\d-(?:01|04|07|10)(?![\d-])/g;

const rootFields = (def) => def.selectionSet.selections.filter((s) => s.kind === Kind.FIELD).map((s) => s.name.value);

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
 * idempotent: { mutation name: first version that requires a key }, built from Shopify's own descriptions
 * schemas: { admin: { from, to }, storefront: { from, to }, customer: { from, to } }
 */
export function scan(files, schemas, idempotent, to) {
  const blocks = [], unreadable = [], pins = [];
  for (const { path, text } of files) {
    const found = extract(path, text);
    blocks.push(...found.blocks);
    unreadable.push(...found.unreadable);
    text.split('\n').forEach((l, i) => {
      if (l.length < 2000) for (const v of l.match(VERSION) || []) pins.push({ file: path, line: i + 1, version: v });
    });
  }
  const fragments = new Map();
  for (const b of blocks) if (b.def.kind === Kind.FRAGMENT_DEFINITION) {
    const name = b.def.name.value;
    fragments.set(name, [...(fragments.get(name) || []), b]);
  }

  const breaks = new Map(), values = new Map();
  let checked = 0, notShopify = 0, alreadyInvalid = 0;
  for (const b of blocks) {
    if (b.def.kind !== Kind.OPERATION_DEFINITION) continue;
    const parts = withFragments(b, fragments);
    const options = Object.entries(schemas)
      .filter(([, s]) => {
        const known = s.from.getRootType(b.def.operation)?.getFields() || {};
        return rootFields(b.def).some((f) => known[f]);
      })
      .map(([api, s]) => ({ api, s, before: errorsIn(s.from, parts) }))
      .sort((x, y) => x.before.length - y.before.length);
    if (!options.length) { notShopify++; continue; }
    checked++;
    const { api, s, before } = options[0];
    if (before.length) alreadyInvalid++;
    const old = new Set(before.map((e) => e.message));
    const operation = b.def.name?.value || '(unnamed)';
    for (const e of errorsIn(s.to, parts)) {
      if (!old.has(e.message)) breaks.set(`${e.file}:${e.line}:${e.message}`, { ...e, kind: 'schema', reason: replacement(s.from, e.message), api, operation });
    }
    if (api === 'admin') {
      for (const e of idempotencyBreaks(b, idempotent, to)) breaks.set(`${e.file}:${e.line}:${e.message}`, { ...e, api, operation });
      for (const e of missingFromQuantity(b, files, to)) values.set(`${e.file}:${e.line}:${e.at}`, { ...e, api, operation });
    }
    for (const v of b.def.variableDefinitions || []) {
      const type = typeFromAST(s.from, v.type);
      if (!type) continue;
      for (const n of narrowedInputs(type, s.to)) {
        const word = new RegExp(`(?<![\\w])${n.name}(?![\\w])`);
        const uses = files.flatMap(({ path, text }) => text.split('\n').flatMap((l, i) => (word.test(l) ? [{ file: path, line: i + 1 }] : [])));
        values.set(`${b.file}:${b.line}:${n.at}`, { file: b.file, line: b.line, api, operation, variable: v.variable.name.value, ...n, uses });
      }
    }
  }
  return { files: files.length, checked, notShopify, alreadyInvalid, unreadable, pins, breaks: [...breaks.values()], values: [...values.values()] };
}
