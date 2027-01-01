import { buildClientSchema } from 'graphql';

export const APIS = { admin: 'Admin', storefront: 'Storefront', customer: 'Customer Account' };
export const VERSIONS = ['2025-10', '2026-01', '2026-04', '2026-07', '2026-10', '2027-01'];

// The Shopify package each schema is read from, and the day that package was published.
export const packageFor = (v) => (v < '2026-01' ? { version: '1.5.0', date: '2025-11-17' } : { version: '1.19.8', date: '2026-12-17' });
/** True when the schema was taken before the version went stable, on the first day of its quarter. */
export const isCandidate = (v) => `${v}-01` > packageFor(v).date;

export async function loadPair(from, to, read) {
  const out = {};
  await Promise.all(Object.keys(APIS).map(async (api) => {
    const [a, b] = await Promise.all([read(api, from), read(api, to)]);
    out[api] = { from: buildClientSchema(a), to: buildClientSchema(b) };
  }));
  return out;
}
