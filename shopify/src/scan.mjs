import {
  getNamedType, isCompositeType, isEnumType, isInputObjectType, isListType, isNonNullType, isRequiredInputField, isAbstractType,
  Kind, print, specifiedRules, TypeInfo, typeFromAST, validate, visit, visitWithTypeInfo,
} from 'graphql';
import { extract, lines, looksCommented } from './extract.mjs';
import { runtimeRules } from './runtime-rules.mjs';

const SKIP = new Set([
  'KnownFragmentNamesRule', 'NoUnusedFragmentsRule', 'NoUnusedVariablesRule',
  'UniqueOperationNamesRule', 'LoneAnonymousOperationRule', 'UniqueFragmentNamesRule',
]);
const RULES = specifiedRules.filter((r) => !SKIP.has(r.name));
const VERSION = /(?<![\d-])20\d\d-(?:01|04|07|10)(?![\d-])/g;

/** Every root field of the compared schemas: what the census looks for. */
function rootIndex(schemas) {
  const roots = new Map();
  for (const { from, to } of Object.values(schemas)) for (const schema of [from, to]) {
    for (const [type, mutation] of [[schema.getQueryType(), false], [schema.getMutationType(), true]]) {
      for (const f of Object.values(type?.getFields() || {})) {
        const root = roots.get(f.name) || { mutation, args: new Set(), fields: new Set() };
        const returned = getNamedType(f.type);
        f.args.forEach((a) => root.args.add(a.name));
        if (isCompositeType(returned) && returned.getFields) Object.keys(returned.getFields()).forEach((n) => root.fields.add(n));
        roots.set(f.name, root);
      }
    }
  }
  return roots;
}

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

/** The block with the fragments it spreads, and why any of them is not there. */
function withFragments(block, fragments) {
  const picked = new Map(), gaps = new Map();
  const walk = (def) => visit(def, {
    FragmentSpread(node) {
      const name = node.name.value;
      if (picked.has(name) || gaps.has(name)) return;
      const all = fragments.get(name) || [];
      const near = all.filter((f) => f.file === block.file);
      const options = near.length ? near : all;
      if (!options.length) { gaps.set(name, `the fragment ${name} was not found in these files`); return; }
      if (new Set(options.map((f) => print(f.def))).size > 1) { gaps.set(name, `there are different fragments named ${name}, and which one this query uses was not worked out`); return; }
      picked.set(name, options[0]);
      walk(options[0].def);
    },
  });
  walk(block.def);
  return { parts: [block, ...picked.values()], gaps: [...gaps.values()] };
}

const lineOf = (part, node) => part.line + (node?.loc ? node.loc.startToken.line - 1 : 0);

function errorsIn(schema, parts) {
  const document = { kind: Kind.DOCUMENT, definitions: parts.map((p) => p.def) };
  const owner = new Map(parts.map((p) => [p.def.loc.source, p]));
  return validate(schema, document, RULES, { maxErrors: 500 }).map((e) => {
    const node = e.nodes?.[0];
    const part = owner.get(node?.loc?.source) || parts[0];
    return { file: part.file, line: lineOf(part, node), message: e.message };
  });
}

/** Shopify's own note on what replaces a removed field, when the older schema carries one. */
function replacement(schema, message) {
  const [, field, type] = message.match(/^(?:Field|Cannot query field) "(\w+)" (?:is not defined by|on) type "(\w+)"/) || [];
  return schema.getType(type || '')?.getFields?.()[field]?.deprecationReason || null;
}

/** Can code written for values of type `a` take every value of type `b`? */
function fits(a, b) {
  if (isNonNullType(a)) return isNonNullType(b) && fits(a.ofType, b.ofType);
  if (isNonNullType(b)) return fits(a, b.ofType);
  if (isListType(a)) return isListType(b) && fits(a.ofType, b.ofType);
  return !isListType(b) && a.name === b.name;
}

/** Fields the query reads that still exist but return something else. Validation accepts these. */
function changedResults(schemas, parts, to) {
  const out = [], info = new TypeInfo(schemas.from);
  for (const part of parts) visit(part.def, visitWithTypeInfo(info, { Field(node) {
    const parent = info.getParentType(), before = info.getFieldDef();
    const after = parent && schemas.to.getType(parent.name)?.getFields?.()[node.name.value];
    if (!before || !after) return;
    const name = `${parent.name}.${node.name.value}`;
    const add = (text) => out.push({ file: part.file, line: lineOf(part, node), at: `${name}: ${text}`, text: `${name} ${text}` });
    if (!fits(before.type, after.type)) add(`changes type from ${before.type} to ${after.type} on ${to}. Check the code that reads it.`);
    const a = getNamedType(before.type), b = schemas.to.getType(a.name);
    if (isEnumType(a) && isEnumType(b)) {
      const gone = a.getValues().filter((v) => !b.getValue(v.name)).map((v) => v.name);
      if (gone.length) add(`no longer returns ${gone.join(', ')} on ${to}. Check the code that compares it.`);
    }
    if (isAbstractType(a) && isAbstractType(b)) {
      const left = new Set(schemas.to.getPossibleTypes(b).map((t) => t.name));
      const gone = schemas.from.getPossibleTypes(a).map((t) => t.name).filter((n) => !left.has(n));
      if (gone.length) add(`no longer returns ${gone.join(', ')} on ${to}.`);
    }
  } }));
  return out;
}

/** Input types reachable from a variable whose accepted values got narrower in the target version. */
function narrowedInputs(type, target, seen = new Set(), out = []) {
  const from = getNamedType(type);
  if (seen.has(from.name)) return out;
  seen.add(from.name);
  const to = target.getType(from.name);
  const note = (x) => (x.deprecationReason ? `Shopify: ${x.deprecationReason}` : null);
  if (isEnumType(from) && isEnumType(to)) {
    for (const v of from.getValues()) if (!to.getValue(v.name)) out.push({ at: `${from.name}.${v.name}`, name: v.name, kind: 'enum value removed', reason: note(v) });
  }
  if (!isInputObjectType(from) || !isInputObjectType(to)) return out;
  const next = to.getFields();
  for (const f of Object.values(from.getFields())) {
    const at = `${from.name}.${f.name}`;
    if (!next[f.name]) out.push({ at, name: f.name, kind: 'input field removed', reason: note(f) });
    else if (isRequiredInputField(next[f.name]) && !isRequiredInputField(f)) out.push({ at, name: f.name, kind: 'input field now required', reason: null });
    else if (!fits(next[f.name].type, f.type) && !isRequiredInputField(next[f.name])) out.push({ at, name: f.name, kind: `input type changes from ${f.type} to ${next[f.name].type}`, reason: null });
    narrowedInputs(f.type, target, seen, out);
  }
  for (const f of Object.values(next)) {
    if (!from.getFields()[f.name] && isRequiredInputField(f)) out.push({ at: `${from.name}.${f.name}`, name: f.name, kind: 'new required input field', reason: null });
  }
  return out;
}

/** What changes for one operation or fragment on one API. */
function compare(s, before, parts, to, uses) {
  const old = new Set(before.map((e) => e.message));
  const breaks = errorsIn(s.to, parts).filter((e) => !old.has(e.message)).map((e) => ({ ...e, kind: 'schema', reason: replacement(s.from, e.message) }));
  const values = changedResults(s, parts, to);
  const [{ def, file, line }] = parts;
  for (const v of def.variableDefinitions || []) {
    const type = typeFromAST(s.from, v.type);
    if (type) for (const n of narrowedInputs(type, s.to)) values.push({ file, line, at: n.at, text: `$${v.variable.name.value} accepts ${n.at}: ${n.kind}.`, reason: n.reason, uses: uses(n.name) });
  }
  return { breaks, values };
}

/**
 * files: [{ path, text }]
 * schemas: { admin: { from, to }, storefront: { from, to }, customer: { from, to } }
 * idempotent: { mutation name: first version that requires a key }, built from Shopify's own descriptions
 *
 * `clear` is true only when everything that looks like GraphQL was parsed, matched to a Shopify schema and compared,
 * and nothing was reported.
 */
export function scan(files, schemas, idempotent, to) {
  const roots = rootIndex(schemas);
  const blocks = [], unread = [], pins = [];
  for (const { path, text } of files) {
    const found = extract(path, text, roots);
    blocks.push(...found.blocks);
    unread.push(...found.unread);
    text.split('\n').forEach((l, i) => {
      if (l.length < 2000) for (const v of l.match(VERSION) || []) pins.push({ file: path, line: i + 1, version: v });
    });
  }

  const cache = new Map();
  const uses = (name, commentsToo = false) => {
    const key = `${name} ${commentsToo}`;
    if (!cache.has(key)) {
      const word = new RegExp(`(?<!\\w)${name}(?!\\w)`, 'g');
      const hits = files.flatMap(({ path, text }) => {
        const found = [...text.matchAll(word)].filter((m) => commentsToo || !looksCommented(text, m.index));
        const lineAt = found.length ? lines(text) : null;
        return found.map((m) => ({ file: path, line: lineAt(m.index) }));
      });
      cache.set(key, [...new Map(hits.map((h) => [`${h.file}:${h.line}`, h])).values()]);
    }
    return cache.get(key);
  };

  const fragments = new Map();
  for (const b of blocks) if (b.def.kind === Kind.FRAGMENT_DEFINITION) {
    const name = b.def.name.value;
    fragments.set(name, [...(fragments.get(name) || []), b]);
  }

  const breaks = new Map(), values = new Map(), commented = new Map(), notShopify = [], alreadyInvalid = [];
  const reached = new Set();
  let checked = 0;

  const report = (b, found) => {
    const where = (x) => `${x.file}:${x.line}:${x.message || x.at}`;
    if (b.commented) {
      for (const x of [...found.breaks, ...found.values]) commented.set(where(x), { file: x.file, line: x.line, message: x.message || x.text });
      return;
    }
    for (const x of found.breaks) breaks.set(where(x), x);
    for (const x of found.values) values.set(where(x), x);
  };

  const check = (b) => {
    const isOperation = b.def.kind === Kind.OPERATION_DEFINITION;
    const operation = b.def.name?.value || '(unnamed)';
    const { parts, gaps } = withFragments(b, fragments);
    for (const why of gaps) unread.push({ file: b.file, line: b.line, why });

    const names = isOperation ? rootFields(parts) : [];
    const known = (schema) => (isOperation
      ? names.some((f) => schema.getRootType(b.def.operation)?.getFields()[f])
      : schema.getType(b.def.typeCondition.name.value));
    const options = Object.entries(schemas)
      .filter(([, s]) => known(s.from) || known(s.to))
      .map(([api, s]) => ({ api, s, before: errorsIn(s.from, parts) }))
      .sort((x, y) => x.before.length - y.before.length);
    if (!options.length) { if (names.length || !isOperation) notShopify.push({ file: b.file, line: b.line }); return; }
    checked++;
    parts.forEach((p) => reached.add(p));
    const [{ before }] = options;
    if (before.length) alreadyInvalid.push({ file: b.file, line: b.line, message: before[0].message });

    // The same query can be valid on two APIs. A problem on only one of them depends on where it is sent.
    const results = options.filter((o) => o.before.length === before.length).map((o) => ({ api: o.api, ...compare(o.s, o.before, parts, to, uses) }));
    const tag = (r) => ({ breaks: r.breaks.map((x) => ({ ...x, api: r.api, operation })), values: r.values.map((x) => ({ ...x, api: r.api, operation })) });
    const broken = results.filter((r) => r.breaks.length);
    if (broken.length === results.length) report(b, tag(results[0]));
    else for (const r of results) {
      const { breaks: some, values: others } = tag(r);
      report(b, { breaks: [], values: [...others, ...some.map((x) => ({ ...x, at: x.message, text: `If this goes to the ${r.api} API: ${x.message}` }))] });
    }
  };

  for (const b of blocks) {
    const operation = b.def.name?.value || '(unnamed)';
    const rules = runtimeRules(b, idempotent, schemas.admin.from, to, uses);
    const tagged = (list) => list.map((x) => ({ ...x, api: 'admin', operation }));
    report(b, { breaks: tagged(rules.breaks), values: tagged(rules.checks) });
    unread.push(...rules.unread);
    if (b.def.kind === Kind.OPERATION_DEFINITION) check(b);
  }
  // A fragment no operation here uses is still code that ships.
  for (const b of blocks) if (b.def.kind === Kind.FRAGMENT_DEFINITION && !reached.has(b)) check(b);

  const dedupe = (list) => [...new Map(list.map((x) => [`${x.file}:${x.line}:${x.why}`, x])).values()];
  const result = {
    files: files.length, checked, notShopify, alreadyInvalid, unread: dedupe(unread), commented: [...commented.values()], pins,
    breaks: [...breaks.values()], values: [...values.values()],
  };
  result.open = [result.values, result.unread, alreadyInvalid, notShopify, result.commented].reduce((n, l) => n + l.length, 0);
  result.clear = checked > 0 && !result.breaks.length && !result.open;
  return result;
}
