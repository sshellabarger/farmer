// order_create by text: a buyer who leaves out market_id orders for their own
// account, and ordering for someone else's buyer says which buyer to use.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/services/square-accounts.js', () => ({ ensureFarmVendor: vi.fn(), ensureBuyerCustomer: vi.fn() }));

import { squareOrderCreate } from '../src/tools/orders-square.js';

type Doc = Record<string, unknown>;
function fakeDb(data: Record<string, Record<string, Doc>>) {
  const col = (name: string) => {
    const docs = data[name] ?? {};
    const snap = (rows: [string, Doc][]) => ({ empty: rows.length === 0, docs: rows.map(([id, d]) => ({ id, data: () => d, exists: true })) });
    return {
      doc: (id: string) => ({ get: async () => ({ id, exists: id in docs, data: () => docs[id] }) }),
      where: (field: string, _op: string, value: unknown) => {
        const rows = Object.entries(docs).filter(([, d]) => d[field] === value);
        const q = { limit: (n: number) => ({ get: async () => snap(rows.slice(0, n)) }), get: async () => snap(rows) };
        return q;
      },
    };
  };
  return { collection: col } as any;
}

const db = fakeDb({
  users: { u1: { role: 'admin', name: 'Scott' } },
  markets: { m1: { user_id: 'u1', name: 'Farm Stop' }, m2: { user_id: 'u2', name: 'Other Buyer' } },
  farms: {},
});
const ctx = { db, env: {} as any, userId: 'u1', phone: '+15015550100' };
const items = [{ inventory_id: 'v1', quantity: 20 }];

describe('squareOrderCreate buyer account', () => {
  it('uses the phone\'s own buyer when market_id is left out', async () => {
    const res = await squareOrderCreate({ farm_id: 'f9', items }, ctx);
    expect(res.error).toBe('farm_not_found'); // got past the ownership check
  });

  it('names the right buyer when asked to order for another one', async () => {
    const res = await squareOrderCreate({ farm_id: 'f9', market_id: 'm2', items }, ctx) as { error: string; message: string };
    expect(res.error).toBe('not_allowed');
    expect(res.message).toContain('m1');
  });
});
