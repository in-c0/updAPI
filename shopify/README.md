# Shopify API version check

Finds the GraphQL calls in an app that break when it moves to a newer Shopify API version. It runs in the browser; the code it reads is not uploaded.

```bash
npm install
npm run build   # downloads Shopify's schemas and writes dist/
npm test
npx http-server dist
```

- **Schemas** come from [`@shopify/dev-mcp`](https://www.npmjs.com/package/@shopify/dev-mcp) (ISC), Shopify's own package. The versions used are recorded in `dist/changes.json`.
- **Breaking changes** are the difference between consecutive schemas, computed by `graphql-js`. They are derived from a schema comparison and are not benchmark events: nothing here adds to `events/` or `cases/`.
- **Runtime rules** in `src/runtime-rules.mjs` cover what Shopify requires but the schema does not express: the [`@idempotent` key](https://shopify.dev/changelog/posts/making-idempotency-mandatory-for-inventory-adjustments-and-refund-mutations) and [`changeFromQuantity`](https://shopify.dev/changelog/posts/making-changefromquantity-field-required). The list of mutations is read from Shopify's descriptions at build time.

No call is sent to a store, so a result says what Shopify documents, not what a given store returned.
