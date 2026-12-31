import { buildClientSchema } from 'graphql';

export const APIS = { admin: 'Admin', storefront: 'Storefront', customer: 'Customer Account' };
export const VERSIONS = ['2025-10', '2026-01', '2026-04', '2026-07', '2026-10', '2027-01'];

/** Shopify's rule: a version goes stable at 17:00 UTC on the first day of its quarter. */
export const releasedAt = (v) => new Date(`${v}-01T17:00:00Z`);

export async function loadPair(from, to, read) {
  const out = {};
  await Promise.all(Object.keys(APIS).map(async (api) => {
    const [a, b] = await Promise.all([read(api, from), read(api, to)]);
    out[api] = { from: buildClientSchema(a), to: buildClientSchema(b) };
  }));
  return out;
}
