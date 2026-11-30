// Buyer sales tax exemption details at sign-up, in Settings and by text (Nov 30, 2026).
import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import {
  buyerTaxSchema,
  checkTaxExempt,
  submittedTaxProfile,
  taxStatusForBuyer,
  withoutTaxDetails,
} from '../src/services/tax-exempt.js';

const saveBuyerTaxDetails = vi.fn(async () => ({}));
vi.mock('../src/services/buyer-tax.js', () => ({
  saveBuyerTaxDetails: (...a: unknown[]) => saveBuyerTaxDetails(...(a as [])),
  attachBuyerCertificate: vi.fn(),
  certificateUploadLink: vi.fn(),
}));
vi.mock('../src/services/otp.js', () => ({ sendOtp: vi.fn(async () => {}), verifyOtp: vi.fn(async () => true) }));
vi.mock('../src/services/square-accounts.js', () => ({ ensureBuyerCustomer: vi.fn(), ensureFarmVendor: vi.fn() }));

describe('submittedTaxProfile', () => {
  const input = buyerTaxSchema.parse({
    status: 'exempt_resale',
    certificate_type: 'ST-391',
    signed_date: '2026-11-20',
    permit_number: ' 123 ',
    legal_name: 'Test Grocery LLC',
    legal_address: '',
  });

  it('clears verification, keeps the last order and the uploaded file, and trims blanks', () => {
    const prev = {
      status: 'exempt_resale' as const,
      certificate_type: 'ST-391' as const,
      certificate_file: 'tax-certificates/m1/a.pdf',
      verified_by: 'admin1',
      verified_at: new Date('2026-01-01'),
      last_order_at: new Date('2026-06-01'),
    };
    const p = submittedTaxProfile(input, prev, new Date('2026-11-30'));
    expect(p).toMatchObject({
      verified_by: null,
      verified_at: null,
      certificate_file: 'tax-certificates/m1/a.pdf',
      last_order_at: prev.last_order_at,
      permit_number: '123',
      legal_address: null,
    });
    expect(checkTaxExempt(p).ok).toBe(false);
  });

  it('rejects a buyer trying to submit itself as verified or taxable', () => {
    expect(buyerTaxSchema.safeParse({ status: 'taxable' }).success).toBe(false);
    const parsed = buyerTaxSchema.parse({ status: 'exempt_other', verified: true } as never);
    expect(parsed).not.toHaveProperty('verified');
  });
});

describe('taxStatusForBuyer', () => {
  it('says nothing is on file for a new buyer and never returns the permit number', () => {
    expect(taxStatusForBuyer(undefined)).toMatchObject({ on_file: false, can_order: false, reason: 'missing' });
    const s = taxStatusForBuyer({ status: 'exempt_resale', permit_number: 'SECRET', certificate_file: 'x' });
    expect(JSON.stringify(s)).not.toContain('SECRET');
    expect(s).toMatchObject({ on_file: true, certificate_uploaded: true, reason: 'not_verified' });
  });
});

describe('public market lists hide tax details', () => {
  it('withoutTaxDetails drops the whole tax_exempt map', () => {
    const m = withoutTaxDetails({ id: 'm1', name: 'A', tax_exempt: { permit_number: 'SECRET' } });
    expect(m).toEqual({ id: 'm1', name: 'A' });
  });

  it('GET /api/markets and /api/markets/:id leave out tax_exempt', async () => {
    const { marketRoutes } = await import('../src/routes/markets.js');
    const doc = { id: 'm1', exists: true, data: () => ({ name: 'A', tax_exempt: { permit_number: 'SECRET' } }) };
    const db = {
      collection: () => ({
        orderBy: () => ({ get: async () => ({ docs: [doc] }) }),
        doc: () => ({ get: async () => doc }),
      }),
    };
    const app = Fastify();
    app.decorate('db', db as never);
    app.decorate('env', { NODE_ENV: 'test', JWT_SECRET: 'x' } as never);
    await app.register(marketRoutes);
    await app.ready();
    for (const url of ['/', '/m1']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain('SECRET');
      expect(res.body).not.toContain('tax_exempt');
    }
  });
});

describe('POST /signup with tax details', () => {
  async function signup(extra: Record<string, unknown>) {
    const { authRoutes } = await import('../src/routes/auth.js');
    const writes: string[] = [];
    const db = {
      collection: (name: string) => ({
        where() { return this; },
        limit() { return this; },
        get: async () => ({ empty: true, docs: [] }),
        doc: () => ({ set: async () => { writes.push(name); } }),
      }),
    };
    const app = Fastify();
    app.decorate('db', db as never);
    app.decorate('env', { NODE_ENV: 'test', JWT_SECRET: 'x' } as never);
    await app.register(authRoutes);
    await app.ready();
    return app.inject({
      method: 'POST',
      url: '/signup',
      payload: {
        name: 'T', email: 't@example.com', phone: '+15015550100', role: 'market',
        businessName: 'Test Grocery', location: 'Little Rock, AR', marketType: 'grocery', ...extra,
      },
    });
  }

  it('saves a buyer\'s details as sent from the web', async () => {
    saveBuyerTaxDetails.mockClear();
    const res = await signup({ taxExempt: { status: 'exempt_resale', certificate_type: 'ST-391', legal_name: 'Test Grocery LLC' } });
    expect(res.statusCode).toBe(201);
    expect(saveBuyerTaxDetails).toHaveBeenCalledTimes(1);
    expect((saveBuyerTaxDetails.mock.calls[0] as unknown[])[3]).toMatchObject({ status: 'exempt_resale', legal_name: 'Test Grocery LLC' });
    expect((saveBuyerTaxDetails.mock.calls[0] as unknown[])[4]).toBe('web');
  });

  it('still signs up a buyer who will add it later', async () => {
    saveBuyerTaxDetails.mockClear();
    const res = await signup({});
    expect(res.statusCode).toBe(201);
    expect(saveBuyerTaxDetails).not.toHaveBeenCalled();
  });

  it('refuses a bad tax status', async () => {
    const res = await signup({ taxExempt: { status: 'taxable' } });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
  });
});
