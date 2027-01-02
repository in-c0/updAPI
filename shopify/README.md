# Shopify calls without an @idempotent key

Lists the refund and inventory calls in an app that are written without the [`@idempotent` key](https://shopify.dev/changelog/making-idempotency-mandatory-for-inventory-adjustments-and-refund-mutations) Shopify requires. It runs in the browser; the code it reads is not uploaded.

```bash
npm install
npm run build
npm test
npm run test:page   # clicks through dist/ in Chromium; set CHROMIUM to a headless shell if Playwright has none
npx http-server dist
```

It gives two lists and no verdict:

- **Calls without a key:** `graphql-js` parsed the whole mutation, and the call has a selection and no `@idempotent`. Anything that could hide a key, such as a filled-in value next to the call, keeps it off this list.
- **Places to read yourself:** every other place one of the 17 names is written. This is a text search and says nothing about the key.

It does not see names inside longer ones (`refundCreateMutation`), names spelled another way (`refund_create`) or put together from parts, files it leaves out (named in the result), or a key that is added while the app runs. It does not compare API versions and does not check `changeFromQuantity`.

Shopify's sources disagree on the first version: the changelog says 2026-04, the reference for `refundCreate` says 2026-07.

`wrangler.jsonc` deploys `dist/` as the Worker `updapi`.
