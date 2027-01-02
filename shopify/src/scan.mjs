// Lists Shopify calls that are written without an @idempotent key. It gives no verdict on the rest.
//   calls: proven. graphql-js parsed the whole operation, and the call has a selection and no @idempotent.
//   names: every other place one of the names is written. Plain text search, not judged.
// A doubt moves a call from `calls` to `names`, never out of the result.
import { Kind, Lexer, parse, Source, TokenKind } from 'graphql';

// https://shopify.dev/changelog/making-idempotency-mandatory-for-inventory-adjustments-and-refund-mutations
export const MUTATIONS = [
  'refundCreate', 'inventoryShipmentReceive', 'inventoryAdjustQuantities', 'inventoryMoveQuantities', 'inventorySetQuantities',
  'inventorySetOnHandQuantities', 'inventoryShipmentCreateInTransit', 'inventoryShipmentCreate', 'inventoryTransferCreate',
  'inventoryTransferCreateAsReadyToShip', 'inventoryTransferDuplicate', 'inventoryTransferSetItems', 'inventorySetScheduledChanges',
  'inventoryActivate', 'inventoryShipmentAddItems', 'locationActivate', 'locationDeactivate',
];
const NAMES = new RegExp(`(${MUTATIONS.join('|')})(?!\\w)`, 'g');
const START = /(?:(?<![\w.$-])|(?<=\\[nrt]))(?:mutation|fragment)(?!\w)/g;
const MAX_OPERATION = 20_000;

/** A filled-in value becomes underscores: a name that is never in the list, and never a directive. */
const hide = (s) => '_'.repeat(s.length);

function hideInterpolations(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    let end = -1;
    if (/[$#]/.test(text[i]) && text[i + 1] === '{') {
      for (let j = i + 1, depth = 0; j < text.length; j++) {
        if (text[j] === '{') depth++;
        else if (text[j] === '}' && --depth === 0) { end = j; break; }
      }
    }
    out += end < 0 ? text[i] : hide(text.slice(i, end + 1));
    if (end >= 0) i = end;
  }
  return out;
}

// Each keeps the length of the text, so a position in the parsed operation is a position in the file.
const READINGS = [
  hideInterpolations,
  (s) => hideInterpolations(s).replace(/\\n/g, ' \n').replace(/\\(["$rt])/g, (_, c) => (/[rt]/.test(c) ? '  ' : ` ${c}`)),
  // Python f-strings and similar: {{ is a brace, {x} is a filled-in value. Only when the operation itself opens with {{.
  (s) => !/^[^{(]*(?:\([^)]*\)[^{(]*)?\{\{/.test(s) ? '' : s.replace(/\{\{|\}\}|\{[^{}]*\}/g, (m) => (m === '{{' ? '{ ' : m === '}}' ? ' }' : hide(m))),
];

/** The operation or fragment at the start of `text`, or null when any of it is not GraphQL. */
function definition(text) {
  try {
    const lexer = new Lexer(new Source(text));
    for (let depth = 0, round = 0; ;) {
      const { kind, end } = lexer.advance();
      if (kind === TokenKind.EOF) return null;
      if (kind === TokenKind.PAREN_L) round++;
      else if (kind === TokenKind.PAREN_R) round--;
      else if (round === 0 && kind === TokenKind.BRACE_L) depth++;
      else if (round === 0 && kind === TokenKind.BRACE_R && --depth === 0) {
        const own = text.slice(0, end);
        // A comment that holds an escaped line break would hide what follows it.
        return /#[^\n]*\\n/.test(own) ? null : parse(own).definitions[0];
      }
    }
  } catch { return null; }
}

/** A directive whose name is partly filled in may be the key, so the call is left out. */
function withoutKey(def) {
  const onMutation = def.kind === Kind.OPERATION_DEFINITION ? def.operation === 'mutation' : def.typeCondition.name.value === 'Mutation';
  const fields = (set) => set.selections.flatMap((s) => (s.kind === Kind.FIELD ? [s] : s.kind === Kind.INLINE_FRAGMENT ? fields(s.selectionSet) : []));
  return onMutation ? fields(def.selectionSet).filter((f) => MUTATIONS.includes(f.name.value) && f.selectionSet && !f.directives.some((d) => /^idempotent|__/.test(d.name.value))) : [];
}

function looksCommented(text, index) {
  const before = text.slice(0, index);
  if (/^\s*(\/\/|\*|#(?!\{)|--|<!--)/.test(before.slice(before.lastIndexOf('\n') + 1))) return true;
  const open = [...before.matchAll(/^\s*\/\*/gm)].at(-1);
  return Boolean(open) && !before.slice(open.index).includes('*/');
}

/** files: [{ path, text }] */
export function scan(files) {
  const calls = [], names = [];
  for (const { path, text } of files) {
    const found = [...text.matchAll(NAMES)];
    if (!found.length) continue;
    const proven = new Set();
    for (const { index } of text.matchAll(START)) {
      const own = text.slice(index, index + MAX_OPERATION);
      if (own.search(NAMES) < 0 || looksCommented(text, index)) continue;
      for (const reading of READINGS) {
        const def = definition(reading(own));
        if (!def) continue;
        for (const f of withoutKey(def)) proven.add(index + f.name.loc.start);
        break;
      }
    }
    for (const { index, 1: name } of found) {
      const start = text.lastIndexOf('\n', index - 1) + 1;
      const end = (text.indexOf('\n', index) + 1 || text.length + 1) - 1;
      const from = Math.max(start, index - 60);
      (proven.has(index) ? calls : names).push({ file: path, line: text.slice(0, index).split('\n').length, name, code: text.slice(from, Math.min(end, index + 100)).trim() });
    }
  }
  return { calls, names };
}
