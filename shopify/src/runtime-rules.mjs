// Rules Shopify documents but does not express in the schema, so schema validation and codegen pass.
import { Kind } from 'graphql';

// https://shopify.dev/changelog/posts/making-changefromquantity-field-required
const FROM_QUANTITY_SINCE = '2026-04';
const FROM_QUANTITY = {
  inventoryAdjustQuantities: 'InventoryChangeInput',
  inventoryMoveQuantities: 'InventoryMoveQuantityTerminalInput',
  inventorySetOnHandQuantities: 'InventorySetQuantityInput',
  inventorySetQuantities: 'InventoryQuantityInput',
};

const calls = (block) => block.def.operation === 'mutation' ? block.def.selectionSet.selections.filter((s) => s.kind === Kind.FIELD) : [];
const lineOf = (block, node) => block.line + node.loc.startToken.line - 1;

// `mutation(...) ${DIRECTIVE} {` may add the key at runtime. That cannot be read, so it is not reported.
const directiveUnknown = (block) => /\$\{[^}]*\}\s*\{/.test(block.raw);

export function idempotencyBreaks(block, idempotent, to) {
  return calls(block)
    .filter((c) => idempotent[c.name.value] <= to && !c.directives.some((d) => d.name.value === 'idempotent') && !directiveUnknown(block))
    .map((c) => ({
      file: block.file, line: lineOf(block, c), kind: 'runtime',
      message: `${c.name.value} has no @idempotent key. Shopify requires one from ${idempotent[c.name.value]} and the schema does not show it.`,
    }));
}

export function missingFromQuantity(block, files, to) {
  if (to < FROM_QUANTITY_SINCE || files.some((f) => /\bchangeFromQuantity\b/.test(f.text))) return [];
  return calls(block).filter((c) => FROM_QUANTITY[c.name.value]).map((c) => ({
    file: block.file, line: lineOf(block, c), name: 'changeFromQuantity', at: `${FROM_QUANTITY[c.name.value]}.changeFromQuantity`,
    kind: `never mentioned in these files, and ${c.name.value} needs it from ${FROM_QUANTITY_SINCE}`,
    reason: 'Pass the quantity you expect, or an explicit null to skip the check.',
  }));
}
