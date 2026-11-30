// The website's stock and order pages on Square (Nov 2026).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { removeListing, updateListing, webOrderDetail, WebError } from '../src/services/square-web.js';
import type { Env } from '../src/config/env.js';
import type { AuthUser } from '../src/middleware/rbac.js';

const env = {
  NODE_ENV: 'test', SQUARE_ACCESS_TOKEN: 'sandbox-token', SQUARE_ENVIRONMENT: 'sandbox',
  SQUARE_LOCATION_ID: 'LOC1', SQUARE_CATEGORY_ID: 'CAT1',
} as Env;

const farmer: AuthUser = { id: 'u1', role: 'farmer', phone: null, farmId: 'f1', marketId: null };
const stranger: AuthUser = { id: 'u9', role: 'farmer', phone: null, farmId: 'f9', marketId: null };

// Firestore fake: farms by vendor, harvest lots, listing photos and markets.
function fakeDb() {
  const writes: Array<{ col: string; id?: string; data: Record<string, unknown> }> = [];
  const farm = { id: 'f1', data: () => ({ user_id: 'u1', name: 'Test Farm', square_vendor_id: 'V1' }) };
  const db = {
    writes,
    collection(col: string) {
      return {
        where: () => ({
          limit: () => ({ get: async () => ({ empty: col !== 'farms', docs: col === 'farms' ? [farm] : [] }) }),
          get: async () => ({ docs: [] }),
        }),
        doc: (id: string) => ({
          get: async () => ({ exists: true, data: () => ({ name: col === 'farms' ? 'Test Farm' : 'Corner Cafe' }) }),
          set: async (data: Record<string, unknown>) => { writes.push({ col, id, data }); },
          create: async (data: Record<string, unknown>) => { writes.push({ col, id, data }); },
        }),
      };
    },
  };
  return db as unknown as FirebaseFirestore.Firestore & { writes: typeof writes };
}

const variation = {
  id: 'VAR1', version: 3,
  item_variation_data: {
    item_id: 'ITEM1', name: 'Regular', price_money: { amount: 400, currency: 'USD' },
    item_variation_vendor_infos: [{ item_variation_vendor_info_data: { vendor_id: 'V1' } }],
  },
};

describe('square web pages', () => {
  let calls: Array<{ path: string; body: any }>;
  let openOrders: unknown[];
  let order: unknown;

  beforeEach(() => {
    calls = [];
    openOrders = [];
    order = null;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body?: string }) => {
      const body = init.body ? JSON.parse(init.body) : undefined;
      const path = new URL(url).pathname;
      calls.push({ path, body });
      let json: unknown = {};
      if (path === '/v2/catalog/object/VAR1') json = { object: variation };
      else if (path === '/v2/catalog/object/ITEM1') json = { object: { id: 'ITEM1', version: 2, item_data: { name: 'Test Farm - Tomatoes' } } };
      else if (path === '/v2/orders/search') json = { orders: openOrders };
      else if (path === '/v2/inventory/counts/batch-retrieve') json = { counts: [{ catalog_object_id: 'VAR1', location_id: 'LOC1', state: 'IN_STOCK', quantity: '4' }] };
      else if (path.startsWith('/v2/orders/')) json = { order };
      return { ok: true, status: 200, json: async () => json };
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('sets the depot count to stock left plus what open orders have promised', async () => {
    openOrders = [{ id: 'O1', state: 'OPEN', line_items: [{ uid: 'l1', catalog_object_id: 'VAR1', quantity: '3' }] }];
    await updateListing(fakeDb(), env, farmer, 'VAR1', { remaining: 10 });
    const change = calls.find((c) => c.path === '/v2/inventory/changes/batch-create')!.body.changes[0];
    expect(change).toMatchObject({ type: 'PHYSICAL_COUNT', physical_count: { catalog_object_id: 'VAR1', location_id: 'LOC1', state: 'IN_STOCK', quantity: '13' } });
  });

  it('changes the price on the Square variation', async () => {
    await updateListing(fakeDb(), env, farmer, 'VAR1', { price: 5.25 });
    const upsert = calls.find((c) => c.path === '/v2/catalog/object')!.body.object;
    expect(upsert).toMatchObject({ id: 'VAR1', version: 3 });
    expect(upsert.item_variation_data.price_money.amount).toBe(525);
  });

  it('keeps the produce photo in the app DB', async () => {
    const db = fakeDb();
    await updateListing(db, env, farmer, 'VAR1', { image_url: 'https://example.com/t.jpg' });
    expect(db.writes).toContainEqual(expect.objectContaining({ col: 'listing_photos', id: 'VAR1' }));
    expect(calls.map((c) => c.path)).toEqual(['/v2/catalog/object/VAR1']);
  });

  it("refuses another farm's listing", async () => {
    await expect(updateListing(fakeDb(), env, stranger, 'VAR1', { remaining: 1 })).rejects.toMatchObject({ statusCode: 403 });
    expect(calls.some((c) => c.path === '/v2/inventory/changes/batch-create')).toBe(false);
  });

  it('will not remove a listing that open orders include', async () => {
    openOrders = [{ id: 'O1', state: 'OPEN', line_items: [{ uid: 'l1', catalog_object_id: 'VAR1', quantity: '1' }] }];
    await expect(removeListing(fakeDb(), env, farmer, 'VAR1')).rejects.toBeInstanceOf(WebError);
    expect(calls.some((c) => c.path === '/v2/catalog/object')).toBe(false);
  });

  it('removes a listing by zeroing its stock and archiving the item', async () => {
    await removeListing(fakeDb(), env, farmer, 'VAR1');
    const count = calls.find((c) => c.path === '/v2/inventory/changes/batch-create')!.body.changes[0];
    expect(count.physical_count.quantity).toBe('0');
    const archive = calls.find((c) => c.path === '/v2/catalog/object')!.body.object;
    expect(archive).toMatchObject({ id: 'ITEM1', item_data: { is_archived: true } });
  });

  it('shows an order only to its farm, its buyer or an admin', async () => {
    order = {
      id: 'SQ1', version: 1, state: 'OPEN', reference_id: 'FL-1001', created_at: '2026-11-29T15:00:00Z',
      metadata: { farm_id: 'f1', buyer_id: 'm1' }, total_money: { amount: 1200, currency: 'USD' },
      line_items: [{ uid: 'l1', name: 'Test Farm - Tomatoes', quantity: '3', catalog_object_id: 'VAR1', base_price_money: { amount: 400 }, total_money: { amount: 1200 } }],
      fulfillments: [{ uid: 'f', type: 'PICKUP', state: 'PROPOSED' }],
    };
    const detail = await webOrderDetail(fakeDb(), env, farmer, 'SQ1');
    expect(detail).toMatchObject({ order_number: 'FL-1001', total: 12, farm_name: 'Test Farm', market_name: 'Corner Cafe' });
    expect(detail.items[0]).toMatchObject({ quantity: 3, unit_price: 4 });
    await expect(webOrderDetail(fakeDb(), env, stranger, 'SQ1')).rejects.toMatchObject({ statusCode: 403 });
  });
});
