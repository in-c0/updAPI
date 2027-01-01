// Rules Shopify documents that GraphQL validation does not catch.
//
// Shopify's sources disagree on the first version. The changelog and the schemas in @shopify/dev-mcp say 2026-04.
// The current reference says 2026-07 on the pages read (refundCreate, inventoryAdjustQuantities, inventorySetQuantities).
// From 2026-07 both agree, so a missing key is a problem there and only a warning on 2026-04.
import { getNamedType, isInputObjectType, Kind } from 'graphql';
import { interpolationEnd } from './extract.mjs';

export const SOURCES_AGREE_FROM = '2026-07';
const DISPUTED = 'Shopify\'s changelog says from 2026-04, its current reference says from 2026-07.';

// https://shopify.dev/changelog/posts/making-changefromquantity-field-required
// inventorySetQuantities: from its own description in the schema.
const FROM_QUANTITY_SINCE = '2026-04';
export const FROM_QUANTITY = {
  inventoryAdjustQuantities: 'InventoryChangeInput',
  inventoryMoveQuantities: 'InventoryMoveQuantityTerminalInput',
  inventorySetOnHandQuantities: 'InventorySetQuantityInput',
  inventorySetQuantities: 'InventoryQuantityInput',
  productVariantsBulkUpdate: 'InventoryAdjustmentInput',
};

/** Fields called on the mutation root, including inside inline fragments and fragments on Mutation. */
function calls({ def }) {
  const onMutation = def.kind === Kind.OPERATION_DEFINITION ? def.operation === 'mutation' : def.typeCondition.name.value === 'Mutation';
  const fields = (set) => set.selections.flatMap((s) => (s.kind === Kind.FIELD ? [s] : s.kind === Kind.INLINE_FRAGMENT ? fields(s.selectionSet) : []));
  return onMutation ? fields(def.selectionSet) : [];
}
const at = (block, node) => ({ file: block.file, line: block.line + node.loc.startToken.line - 1 });

function hasKey(call, raw) {
  const key = call.directives.find((d) => d.name.value === 'idempotent')?.arguments.find((a) => a.name.value === 'key')?.value;
  if (!key || key.kind === Kind.NULL) return false;
  // A key such as "${id}" is blank once its filled-in part is removed for parsing.
  return key.kind !== Kind.STRING || key.value.trim() !== '' || /\{/.test(raw.slice(key.loc.start, key.loc.end));
}

/** Is something filled in between this call's arguments and its selection, where a directive would go? */
function directiveFilledIn({ blanked, raw: text, doubled }, name, nth) {
  // `blanked` has no comments; with doubled braces a filled-in value is only visible in the text itself.
  const raw = doubled ? text : blanked;
  const start = [...raw.matchAll(new RegExp(`(?<!\\w)${name}(?!\\w)`, 'g'))][nth]?.index;
  if (start === undefined) return false;
  let depth = 0;
  for (let i = start + name.length; i < raw.length; i++) {
    if (doubled && raw[i] === '{' && raw[i + 1] !== '{') {
      if (depth === 0) return true;
      i = raw.indexOf('}', i);
    } else if ((raw[i] === '$' || raw[i] === '#') && raw[i + 1] === '{') {
      if (depth === 0) return true;
      i = interpolationEnd(raw, i);
    } else if (raw[i] === '(') depth++;
    else if (raw[i] === ')') depth--;
    else if (depth === 0 && /[{}]/.test(raw[i])) return false;
  }
  return false;
}

function reaches(type, name, seen = new Set()) {
  const t = getNamedType(type);
  if (t.name === name) return true;
  if (!isInputObjectType(t) || seen.has(t.name)) return false;
  seen.add(t.name);
  return Object.values(t.getFields()).some((f) => reaches(f.type, name, seen));
}

/** Literal objects of `typeName` inside an argument, and variables that may carry one. */
function find(value, type, typeName, out) {
  const t = getNamedType(type);
  if (value.kind === Kind.VARIABLE) { if (reaches(t, typeName)) out.variables.push(value.name.value); }
  else if (value.kind === Kind.LIST) value.values.forEach((v) => find(v, t, typeName, out));
  else if (value.kind === Kind.OBJECT) {
    if (t.name === typeName) out.objects.push(value);
    for (const f of value.fields) { const next = t.getFields?.()[f.name.value]; if (next) find(f.value, next.type, typeName, out); }
  }
  return out;
}

/** Returns { breaks, checks, unread } for one block. `uses(name)` lists where a name appears, without what looks commented out unless asked. */
export function runtimeRules(block, idempotent, schema, to, uses) {
  const breaks = [], checks = [], unread = [], seen = {};
  const agreed = to >= SOURCES_AGREE_FROM;
  for (const call of calls(block)) {
    const name = call.name.value;
    const nth = seen[name] = (seen[name] ?? -1) + 1;
    const where = at(block, call);

    if (idempotent[name] <= to && !hasKey(call, block.raw)) {
      if (directiveFilledIn(block, name, nth)) unread.push({ ...where, why: `the directive on ${name} is filled in at runtime, so its @idempotent key could not be checked` });
      else if (agreed) breaks.push({ ...where, kind: 'runtime', message: `${name} has no @idempotent key. Shopify requires one on ${to}, and validation does not catch it.` });
      else checks.push({ ...where, at: `${name}.@idempotent`, text: `${name} has no @idempotent key. ${DISPUTED}` });
    }

    const typeName = FROM_QUANTITY[name];
    if (!typeName || to < FROM_QUANTITY_SINCE) continue;
    const args = schema.getMutationType().getFields()[name]?.args || [];
    const out = { objects: [], variables: [] };
    for (const a of call.arguments) { const arg = args.find((x) => x.name === a.name.value); if (arg) find(a.value, arg.type, typeName, out); }
    for (const o of out.objects) {
      if (o.fields.some((f) => f.name.value === 'changeFromQuantity')) continue;
      const text = `${name} sends no changeFromQuantity here. Shopify wants the quantity you expect, or an explicit null.`;
      if (agreed) breaks.push({ ...at(block, o), kind: 'runtime', message: `${text} Validation does not catch it.` });
      else checks.push({ ...at(block, o), at: `${typeName}.changeFromQuantity`, text: `${text} ${DISPUTED}` });
    }
    // On this mutation the quantity is optional, so it only matters when the app adjusts stock with it.
    if (name === 'productVariantsBulkUpdate' && !uses('quantityAdjustments', true).length) continue;
    if (out.variables.length) {
      checks.push({
        ...where, at: `${typeName}.changeFromQuantity`, uses: uses('changeFromQuantity'),
        text: `$${out.variables[0]} must carry changeFromQuantity for ${name}: the quantity you expect, or an explicit null.${agreed ? '' : ` ${DISPUTED}`}`,
      });
    }
  }
  return { breaks, checks, unread };
}
