import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, requireRole } from '../middleware/rbac.js';
import { loadFeeRules, validateRule, type FeeRule } from '../services/fees.js';
import { checkTaxExempt } from '../services/tax-exempt.js';
import { readTaxCertificate } from '../services/storage.js';
import { buildWeeklyPayout } from '../services/payouts.js';
import { squareEnabled } from '../services/square.js';
import { loadSchedule, nextBuyerDays, validateSchedule, WEEKDAYS, type WholesaleSchedule } from '../services/schedule.js';

/**
 * SJCA staff tools for wholesale (admin only): fee rules, buyer tax
 * certificates, and the weekly payout sold list.
 */

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const feeRuleSchema = z.object({
  name: z.string().min(1).max(60),
  code: z.string().min(1).max(40),
  percent: z.number().gt(0).lt(100).nullable(),
  flat_cents: z.number().int().positive().nullable(),
  payer: z.enum(['buyer', 'farmer']),
  applies_to: z.enum(['all', 'delivery', 'farm_pickup']),
  per: z.enum(['order', 'buyer_delivery_day', 'farm_pickup_day']),
  farm_id: z.string().nullable().optional(),
  buyer_id: z.string().nullable().optional(),
  effective_from: day,
  effective_to: day.nullable().optional(),
  active: z.boolean(),
});

const taxExemptSchema = z.object({
  status: z.enum(['exempt_resale', 'exempt_other', 'taxable']),
  certificate_type: z.enum(['ST-391', 'SST-F0003', 'out_of_state_permit']).nullable(),
  certificate_file: z.string().nullable().optional(),
  signed_date: day.nullable(),
  permit_number: z.string().max(40).nullable().optional(),
  legal_name: z.string().max(200).nullable().optional(),
  legal_address: z.string().max(300).nullable().optional(),
  /** true = staff checked name, address and permit number against the certificate. */
  verified: z.boolean(),
});

export async function wholesaleAdminRoutes(app: FastifyInstance) {
  const auth = authenticate(app);
  const adminOnly = requireRole('admin');
  const pre = { preHandler: [auth, adminOnly] };

  // ─── Fee rules ───
  app.get('/fee-rules', pre, async () => ({ rules: await loadFeeRules(app.db) }));

  // Create or replace one rule. Leave percent and flat_cents null to keep a placeholder.
  app.put('/fee-rules/:id', pre, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = feeRuleSchema.parse(request.body);
    const rule: FeeRule = { id, ...body };
    const problems = validateRule(rule);
    if (problems.length) return reply.status(400).send({ error: `This fee can't be saved: ${problems.join('; ')}.`, problems });
    await app.db.collection('fee_rules').doc(id).set({ ...body, updated_by: request.authUser!.id, updated_at: new Date() });
    return { success: true, rule };
  });

  // ─── Standard days: farm drop-off, SJCA pickup, buyer delivery ───
  app.get('/schedule', pre, async () => {
    const schedule = await loadSchedule(app.db);
    const raw = (await app.db.collection('wholesale_settings').doc('schedule').get()).data() ?? null;
    return { schedule: raw ? { ...raw, updated_at: undefined } : null, next_days: schedule ? nextBuyerDays(schedule, new Date(), 4) : [] };
  });

  app.put('/schedule', pre, async (request, reply) => {
    const days = z.array(z.enum(WEEKDAYS)).max(7);
    const win = z.string().max(40).nullable();
    const body: WholesaleSchedule = z.object({
      dropoff_days: days, dropoff_window: win,
      pickup_days: days, pickup_window: win,
      buyer_days: days, buyer_window: win,
      cutoff_hours: z.number().int().min(0).max(168),
    }).parse(request.body);
    const problems = validateSchedule(body);
    if (problems.length) return reply.status(400).send({ error: `These days can't be saved: ${problems.join('; ')}.`, problems });
    await app.db.collection('wholesale_settings').doc('schedule').set({ ...body, updated_by: request.authUser!.id, updated_at: new Date() });
    return { success: true, schedule: body, next_days: nextBuyerDays(body, new Date(), 4) };
  });

  // ─── Buyer tax-exempt certificates ───
  app.post('/buyers/:id/tax-exempt', pre, async (request, reply) => {
    const { id } = request.params as { id: string };
    const ref = app.db.collection('markets').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return reply.status(404).send({ error: 'Buyer not found' });
    const { verified, ...body } = taxExemptSchema.parse(request.body);
    const prev = doc.data()?.tax_exempt ?? {};
    const profile = {
      ...body,
      certificate_file: body.certificate_file ?? prev.certificate_file ?? null,
      submitted_at: prev.submitted_at ?? null,
      last_order_at: prev.last_order_at ?? null,
      verified_by: verified ? request.authUser!.id : null,
      verified_at: verified ? new Date() : null,
    };
    await ref.update({ tax_exempt: profile });
    const check = checkTaxExempt(profile);
    return { success: true, can_order: check.ok, ...(check.ok ? { renew_soon: check.renew_soon } : { reason: check.reason }) };
  });

  // Buyers who cannot order, or whose certificate lapses within a month. The permit number is not listed.
  app.get('/buyers/tax-exempt', pre, async () => {
    const snap = await app.db.collection('markets').get();
    const now = new Date();
    const buyers = snap.docs
      .map((d) => ({ id: d.id, name: d.data().name as string, check: checkTaxExempt(d.data().tax_exempt, now) }))
      .filter((b) => !b.check.ok || b.check.renew_soon)
      .map((b) => ({ id: b.id, name: b.name, ...(b.check.ok ? { status: 'renew_soon' } : { status: b.check.reason }) }));
    return { buyers };
  });

  // Every buyer's exemption details, for staff to check. Staff only, so the permit number is included.
  app.get('/buyers/tax-review', pre, async () => {
    const snap = await app.db.collection('markets').get();
    const now = new Date();
    const iso = (v: any) => (v?.toDate ? v.toDate() : v ? new Date(v) : null)?.toISOString() ?? null;
    const buyers = snap.docs.map((d) => {
      const m = d.data();
      const t = m.tax_exempt ?? null;
      const check = checkTaxExempt(t, now);
      return {
        id: d.id,
        name: m.name as string,
        state: check.ok ? (check.renew_soon ? 'renew_soon' : 'ok') : check.reason,
        status: t?.status ?? null,
        certificate_type: t?.certificate_type ?? null,
        signed_date: t?.signed_date ?? null,
        permit_number: t?.permit_number ?? null,
        legal_name: t?.legal_name ?? null,
        legal_address: t?.legal_address ?? null,
        has_certificate: !!t?.certificate_file,
        submitted_at: iso(t?.submitted_at),
        verified_at: iso(t?.verified_at),
        last_order_at: iso(t?.last_order_at),
      };
    });
    // Waiting on staff first, then the rest by name.
    const rank = (s: string) => (s === 'not_verified' ? 0 : s === 'lapsed' || s === 'renew_soon' ? 1 : s === 'missing' ? 2 : 3);
    buyers.sort((a, b) => rank(a.state) - rank(b.state) || String(a.name).localeCompare(String(b.name)));
    return { buyers };
  });

  // Open a buyer's stored certificate. Staff only; the file is never public.
  app.get('/buyers/:id/tax-certificate', pre, async (request, reply) => {
    const { id } = request.params as { id: string };
    const path = (await app.db.collection('markets').doc(id).get()).data()?.tax_exempt?.certificate_file;
    if (!path) return reply.status(404).send({ error: 'No certificate on file' });
    const { buffer, contentType } = await readTaxCertificate(app.env, path);
    return reply
      .header('Content-Type', contentType)
      .header('Content-Disposition', 'inline')
      .header('Cache-Control', 'private, no-store')
      .send(buffer);
  });

  // ─── Weekly farmer payout ───
  // Build (or rebuild, while still a draft) the sold list for the week before the given day's Tuesday.
  app.post('/payouts/run', pre, async (request, reply) => {
    if (!squareEnabled(app.env)) return reply.status(400).send({ error: 'Square is not configured' });
    const { date } = z.object({ date: day.optional() }).parse(request.body ?? {});
    const run = await buildWeeklyPayout(app.db, app.env, date ? new Date(`${date}T18:00:00Z`) : new Date());
    return { success: true, run };
  });

  app.get('/payouts/:payDay', pre, async (request, reply) => {
    const { payDay } = request.params as { payDay: string };
    const doc = await app.db.collection('payout_runs').doc(payDay).get();
    if (!doc.exists) return reply.status(404).send({ error: 'No payout run for that day' });
    return { run: doc.data() };
  });

  // Mark a run reviewed or paid. Once off draft it is never rebuilt.
  app.put('/payouts/:payDay/status', pre, async (request, reply) => {
    const { payDay } = request.params as { payDay: string };
    const { status } = z.object({ status: z.enum(['draft', 'reviewed', 'paid']) }).parse(request.body);
    const ref = app.db.collection('payout_runs').doc(payDay);
    if (!(await ref.get()).exists) return reply.status(404).send({ error: 'No payout run for that day' });
    await ref.update({ status, status_by: request.authUser!.id, status_at: new Date() });
    return { success: true, status };
  });
}
