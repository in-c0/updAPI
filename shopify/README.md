# Shopify API version check

Finds the GraphQL calls in an app that break when it moves to a newer Shopify API version. It runs in the browser; the code it reads is not uploaded.

```bash
npm install
npm run build   # downloads Shopify's schemas and writes dist/
npm test
npm run test:page   # clicks through dist/ in Chromium; set CHROMIUM to its path if Playwright has none
npx http-server dist
```

- **Schemas** come from [`@shopify/dev-mcp`](https://www.npmjs.com/package/@shopify/dev-mcp) (ISC), Shopify's own package. The versions used are recorded in `dist/changes.json`.
- **Breaking changes** are the difference between consecutive schemas, computed by `graphql-js`. They are derived from a schema comparison and are not benchmark events: nothing here adds to `events/` or `cases/`.
- **Runtime rules** in `src/runtime-rules.mjs` cover what Shopify documents but GraphQL validation does not catch: the [`@idempotent` key](https://shopify.dev/changelog/posts/making-idempotency-mandatory-for-inventory-adjustments-and-refund-mutations) and [`changeFromQuantity`](https://shopify.dev/changelog/posts/making-changefromquantity-field-required). The list of mutations is read from Shopify's descriptions at build time.
- **Start version of those rules**: Shopify's sources disagree. The changelog and the packaged schemas say 2026-04. The current reference says 2026-07 for `refundCreate`, `inventoryAdjustQuantities` and `inventorySetQuantities`; the other mutations were not compared. A missing key is a problem from 2026-07 and something to check on 2026-04.
- **When it says "Nothing found"**: only when every piece of text that looks like a Shopify query was parsed, matched to a schema and compared, and nothing was reported. Two passes decide that. `src/extract.mjs` first parses what it can, then searches the rest for Shopify field names and common query parts. Anything left is listed and the result is "Partly checked". Text that looks commented out is checked as well.
- **What the search can still miss**: a piece with no Shopify root field and none of `edges`, `nodes`, `node`, `userErrors`, `pageInfo` or `... on`, such as a string holding only `id title legacyMode`. The query it is filled into is listed as filled in at runtime.

No call is sent to a store, so a result says what Shopify documents, not what a given store returned.
