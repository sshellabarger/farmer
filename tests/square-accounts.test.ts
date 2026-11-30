// Square setup for new accounts: farm → Square vendor, buyer → Square customer.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ensureBuyerCustomer, ensureFarmVendor, toE164 } from '../src/services/square-accounts.js';
import type { Env } from '../src/config/env.js';

const env = {
  NODE_ENV: 'test', SQUARE_ACCESS_TOKEN: 'sandbox-token', SQUARE_ENVIRONMENT: 'sandbox',
  SQUARE_LOCATION_ID: 'LOC1', SQUARE_CATEGORY_ID: 'CAT1',
} as Env;

// Firestore fake: one collection of docs, with update() and an equality where().
function fakeDb(docs: Record<string, Record<string, Record<string, unknown>>>) {
  const updates: Array<{ col: string; id: string; data: Record<string, unknown> }> = [];
  const db = {
    updates,
    collection(col: string) {
      const store = (docs[col] ??= {});
      return {
        doc: (id: string) => ({
          get: async () => ({ exists: id in store, data: () => store[id] }),
          update: async (data: Record<string, unknown>) => {
            updates.push({ col, id, data });
            store[id] = { ...store[id], ...data };
          },
        }),
        where: (field: string, _op: string, value: unknown) => ({
          limit: () => ({
            get: async () => {
              const hits = Object.entries(store).filter(([, d]) => d[field] === value).map(([id, d]) => ({ id, data: () => d }));
              return { empty: hits.length === 0, docs: hits };
            },
          }),
        }),
      };
    },
  };
  return db as unknown as FirebaseFirestore.Firestore & { updates: typeof updates };
}

describe('square account setup', () => {
  let calls: Array<{ path: string; body: any }>;
  let vendors: unknown[];
  let customersByFilter: (filter: any) => unknown[];

  beforeEach(() => {
    calls = [];
    vendors = [];
    customersByFilter = () => [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body?: string }) => {
      const body = init.body ? JSON.parse(init.body) : undefined;
      const path = new URL(url).pathname;
      calls.push({ path, body });
      let json: unknown = {};
      if (path === '/v2/vendors/search') json = { vendors };
      else if (path === '/v2/vendors/create') json = { vendor: { id: 'V_NEW', name: body.vendor.name, status: 'ACTIVE' } };
      else if (path === '/v2/customers/search') json = { customers: customersByFilter(body.query.filter) };
      else if (path === '/v2/customers') json = { customer: { id: 'C_NEW' } };
      return { ok: true, status: 200, json: async () => json };
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('normalizes US phones for Square', () => {
    expect(toE164('(501) 555-0101')).toBe('+15015550101');
    expect(toE164('1-501-555-0101')).toBe('+15015550101');
    expect(toE164('+15015550101')).toBe('+15015550101');
    expect(toE164('555-0101')).toBeUndefined();
    expect(toE164(null)).toBeUndefined();
  });

  it('returns an already-linked farm without calling Square', async () => {
    const db = fakeDb({ farms: { f1: { name: 'Hill Farm', square_vendor_id: 'V1' } } });
    expect(await ensureFarmVendor(db, env, 'f1')).toBe('V1');
    expect(calls).toHaveLength(0);
  });

  it('creates a vendor for a new farm and saves its id', async () => {
    const db = fakeDb({ farms: { f1: { name: 'Hill Farm', phone: '5015550101', email: 'hill@example.com' } } });
    expect(await ensureFarmVendor(db, env, 'f1')).toBe('V_NEW');
    expect(calls.map((c) => c.path)).toEqual(['/v2/vendors/search', '/v2/vendors/create']);
    const vendor = calls[1].body.vendor;
    expect(vendor).toMatchObject({ name: 'Hill Farm', status: 'ACTIVE' });
    expect(vendor.contacts[0]).toMatchObject({ phone_number: '+15015550101', email_address: 'hill@example.com' });
    expect(db.updates[0]).toMatchObject({ col: 'farms', id: 'f1', data: { square_vendor_id: 'V_NEW' } });
  });

  it('reuses an existing vendor with the same name instead of creating one', async () => {
    vendors = [{ id: 'V_OLD', name: 'hill farm', status: 'ACTIVE' }];
    const db = fakeDb({ farms: { f1: { name: 'Hill Farm' } } });
    expect(await ensureFarmVendor(db, env, 'f1')).toBe('V_OLD');
    expect(calls.map((c) => c.path)).toEqual(['/v2/vendors/search']);
  });

  it('refuses to share one vendor between two FarmLink farms', async () => {
    vendors = [{ id: 'V_OLD', name: 'Hill Farm', status: 'ACTIVE' }];
    const db = fakeDb({ farms: { f1: { name: 'Hill Farm' }, f2: { name: 'Hill Farm', square_vendor_id: 'V_OLD' } } });
    await expect(ensureFarmVendor(db, env, 'f1')).rejects.toThrow(/already linked/);
    expect(db.updates).toHaveLength(0);
  });

  it('uses the same idempotency key on a retry, so a farm never gets two vendors', async () => {
    await ensureFarmVendor(fakeDb({ farms: { f1: { name: 'Hill Farm' } } }), env, 'f1');
    await ensureFarmVendor(fakeDb({ farms: { f1: { name: 'Hill Farm' } } }), env, 'f1');
    const keys = calls.filter((c) => c.path === '/v2/vendors/create').map((c) => c.body.idempotency_key);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('does nothing when Square is not configured', async () => {
    const db = fakeDb({ farms: { f1: { name: 'Hill Farm' } }, markets: { m1: { name: 'Corner Cafe' } } });
    const off = { ...env, SQUARE_ACCESS_TOKEN: '' } as Env;
    expect(await ensureFarmVendor(db, off, 'f1')).toBeNull();
    expect(await ensureBuyerCustomer(db, off, 'm1')).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('creates a customer for a new buyer with its business name, phone and email', async () => {
    const db = fakeDb({ markets: { m1: { name: 'Corner Cafe', phone: '501-555-0102', email: 'orders@cornercafe.example' } } });
    expect(await ensureBuyerCustomer(db, env, 'm1')).toBe('C_NEW');
    expect(calls.map((c) => c.path)).toEqual(['/v2/customers/search', '/v2/customers/search', '/v2/customers']);
    expect(calls[2].body).toMatchObject({
      company_name: 'Corner Cafe', phone_number: '+15015550102', email_address: 'orders@cornercafe.example',
      reference_id: 'farmlink-buyer-m1',
    });
    expect(db.updates[0]).toMatchObject({ col: 'markets', id: 'm1', data: { square_customer_id: 'C_NEW' } });
  });

  it('reuses a customer only when exactly one matches the phone', async () => {
    customersByFilter = (f) => (f.phone_number ? [{ id: 'C_OLD' }] : []);
    const db = fakeDb({ markets: { m1: { name: 'Corner Cafe', phone: '5015550102' } } });
    expect(await ensureBuyerCustomer(db, env, 'm1')).toBe('C_OLD');
    expect(calls.map((c) => c.path)).toEqual(['/v2/customers/search']);
  });

  it('creates a new customer when the phone matches more than one', async () => {
    customersByFilter = (f) => (f.phone_number ? [{ id: 'C_A' }, { id: 'C_B' }] : []);
    const db = fakeDb({ markets: { m1: { name: 'Corner Cafe', phone: '5015550102' } } });
    expect(await ensureBuyerCustomer(db, env, 'm1')).toBe('C_NEW');
  });
});
