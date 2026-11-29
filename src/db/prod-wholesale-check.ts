/**
 * PRODUCTION test of the wholesale updates (Nov 2026), in stages.
 *
 *   npm run prod:wholesale -- --stage=1               # check only: reads, changes nothing
 *   npm run prod:wholesale -- --stage=2               # set up the test farm, buyer and items
 *   npm run prod:wholesale -- --stage=3               # order flow, then cancel (no money moves)
 *   npm run prod:wholesale -- --stage=4               # one order to pay with your own card
 *   npm run prod:wholesale -- --stage=4 --after-pay   # after paying: pick up, payout trial run
 *   npm run prod:wholesale -- --stage=5               # clean up everything the test set up
 *
 * Runs only on a staff computer, never in the deployed app. Settings come from
 * `.env.prodtest` (gitignored; see docs/wholesale.md for the list).
 *
 * Safeguards:
 *   - refuses unless NODE_ENV=production and SQUARE_ENVIRONMENT=production
 *   - refuses unless SQUARE_CATEGORY_ID (the Wholesale category) is set, since
 *     wholesale shares the Little Farm Stop location with store items
 *   - stages 2 to 5 ask you to type the Square location id before they write
 *   - every record it makes is a test record: a test farm and buyer marked
 *     is_test (and hidden from the app's directory), items in the Wholesale
 *     category at this location only, orders numbered TEST- and tagged test
 *   - test orders never reach the weekly farmer payout
 *   - any order over PROD_TEST_MAX_ORDER_CENTS is refused, or cancelled at once
 *   - invoices are SHARE_MANUALLY, so Square emails no one
 *   - texts: off unless ALLOW_REAL_SENDS=true, and then SEND_ALLOWLIST must be
 *     set, so they reach only the numbers on it
 *   - clean-up touches only records marked test
 *
 * The 5% service fee and $5 delivery fee used in stage 3 are TEST VALUES on
 * test-only fee rules; SJCA's real fees are not touched.
 */
import fs from 'node:fs';
import readline from 'node:readline/promises';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { getEnv, type Env } from '../config/env.js';
import { realSendsAllowed } from '../config/send-guard.js';
import { getDb } from './firestore.js';
import { squareOrderCreate, squareOrderUpdate } from '../tools/orders-square.js';
import type { ToolContext } from '../tools/index.js';
import {
  createFarmItem, findFarmItem, getInvoice, getOrder, idempotencyKey, listFarmItems, orderPaid, receiveStock, resolveUnitId,
  searchOrders, squareEnabled, squareRequest, type FarmItem,
} from '../services/square.js';
import { isTestOrder } from '../services/order-notify.js';
import { splitIds } from '../services/fees.js';
import { buildWeeklyPayout } from '../services/payouts.js';
import { DEPOT } from '../config/depot.js';

const FARM_ID = 'prodtest-farm';
const FARM_USER = 'prodtest-farm-user';
const FARM_NAME = 'FarmLink Test Farm';
const BUYER_ID = 'prodtest-buyer';
const BUYER_USER = 'prodtest-buyer-user';
const BUYER_NAME = 'FarmLink Test Buyer';
const ITEM_A = 'Test Tomatoes';
const ITEM_B = 'Test Squash';
const FEE_SERVICE = 'prodtest-service';
const FEE_DELIVERY = 'prodtest-delivery';
// Test values only (stage 3 orders are always cancelled; stage 4 pays the service fee).
const SERVICE_PERCENT = 5;
const DELIVERY_CENTS = 500;
const STOCK_EACH = 10;
const STATE_FILE = '.prodtest-state.json';

let failures = 0;
function check(ok: boolean, label: string, detail?: unknown) {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail !== undefined ? `\n      ${JSON.stringify(detail)}` : ''}`);
}
const info = (label: string) => console.log(`INFO  ${label}`);
const money = (c: number) => `$${(c / 100).toFixed(2)}`;

// ── Settings ──

interface TestSettings { phone: string; email: string; priceCents: number; capCents: number }

function settings(stage: number): TestSettings {
  const missing: string[] = [];
  const need = (k: string) => { const v = (process.env[k] ?? '').trim(); if (!v) missing.push(k); return v; };
  const phone = stage >= 2 ? need('PROD_TEST_PHONE') : '';
  const email = stage === 2 ? need('PROD_TEST_EMAIL') : '';
  const price = stage >= 2 && stage <= 4 ? need('PROD_TEST_ITEM_PRICE_CENTS') : '0';
  const cap = stage >= 2 && stage <= 4 ? need('PROD_TEST_MAX_ORDER_CENTS') : '0';
  if (missing.length) throw new Error(`Set ${missing.join(', ')} in .env.prodtest first.`);
  const priceCents = Number(price);
  const capCents = Number(cap);
  if (!Number.isInteger(priceCents) || priceCents < 0) throw new Error('PROD_TEST_ITEM_PRICE_CENTS must be a whole number of cents.');
  if (!Number.isInteger(capCents) || capCents < 0) throw new Error('PROD_TEST_MAX_ORDER_CENTS must be a whole number of cents.');
  return { phone, email, priceCents, capCents };
}

function guardEnvironment(env: Env) {
  if (env.NODE_ENV !== 'production') throw new Error('Run this with `npm run prod:wholesale`, which sets NODE_ENV=production.');
  if (env.SQUARE_ENVIRONMENT !== 'production') throw new Error('Refusing to run: SQUARE_ENVIRONMENT must be production in .env.prodtest. Use `npm run sandbox:wholesale` for the sandbox.');
  if (!squareEnabled(env)) throw new Error('SQUARE_ACCESS_TOKEN is blank in .env.prodtest.');
  if (!env.SQUARE_LOCATION_ID) throw new Error('SQUARE_LOCATION_ID (the Little Farm Stop location) is blank in .env.prodtest.');
  if (!env.SQUARE_CATEGORY_ID) throw new Error('SQUARE_CATEGORY_ID is blank in .env.prodtest. Wholesale shares the store location, so set it to the Wholesale category id to keep store items out.');
  if (process.env.FIRESTORE_EMULATOR_HOST) throw new Error('FIRESTORE_EMULATOR_HOST is set. Remove it: this test uses the live Firebase database.');
  if (!firebaseProject()) throw new Error('Set GOOGLE_CLOUD_PROJECT in .env.prodtest to the live Firebase project id.');
  if (realSendsAllowed(env) && !env.SEND_ALLOWLIST.trim()) {
    throw new Error('ALLOW_REAL_SENDS=true needs SEND_ALLOWLIST (your own phone) so no one else is texted. Or leave ALLOW_REAL_SENDS off and every text is simulated.');
  }
}

const firebaseProject = () => process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || '';

async function locationOf(env: Env): Promise<{ id: string; name: string; status: string }> {
  return (await squareRequest<{ location: { id: string; name: string; status: string } }>(env, 'GET', `/v2/locations/${encodeURIComponent(env.SQUARE_LOCATION_ID)}`)).location;
}

async function confirm(env: Env, what: string) {
  const loc = await locationOf(env);
  console.log(`\nStage: ${what}`);
  console.log(`Square location: ${loc.name} (${loc.id}), ${loc.status}`);
  console.log(`Firebase project: ${firebaseProject()}`);
  console.log(`Texts: ${realSendsAllowed(env) ? `real, only to SEND_ALLOWLIST` : 'simulated (none sent)'}`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const typed = (await rl.question('\nType the Square location id to go ahead: ')).trim();
  rl.close();
  if (typed !== env.SQUARE_LOCATION_ID) throw new Error('That does not match SQUARE_LOCATION_ID. Nothing was changed.');
  console.log('');
}

// ── Helpers ──

type State = { paid_order_id?: string };
const readState = (): State => (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {});
const writeState = (s: State) => fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));

async function rawOrder(env: Env, id: string): Promise<Record<string, any>> {
  return (await squareRequest<{ order: Record<string, any> }>(env, 'GET', `/v2/orders/${encodeURIComponent(id)}`)).order;
}

/** Write a doc only if it is missing or already a test record. */
async function setTestDoc(db: Firestore, col: string, id: string, data: Record<string, unknown>) {
  const ref = db.collection(col).doc(id);
  const snap = await ref.get();
  if (snap.exists && snap.data()?.is_test !== true) throw new Error(`${col}/${id} exists and is not a test record. Stopping.`);
  await ref.set({ ...data, is_test: true });
}

async function deleteTestDoc(db: Firestore, col: string, id: string) {
  const ref = db.collection(col).doc(id);
  const snap = await ref.get();
  if (!snap.exists) return;
  if (snap.data()?.is_test !== true) { console.log(`WARN  Left ${col}/${id}: not marked as a test record`); return; }
  await ref.delete();
}

async function testParties(db: Firestore) {
  const [farm, buyer] = await Promise.all([db.collection('farms').doc(FARM_ID).get(), db.collection('markets').doc(BUYER_ID).get()]);
  const f = farm.data();
  const b = buyer.data();
  if (!f?.is_test || !b?.is_test || !f.square_vendor_id || !b.square_customer_id) throw new Error('The test farm and buyer are not set up. Run stage 2 first.');
  return { farm: f, buyer: b };
}

async function testItems(env: Env, vendorId: string): Promise<{ a: FarmItem; b: FarmItem }> {
  const farm = { name: FARM_NAME, vendorId };
  const [a, b] = await Promise.all([findFarmItem(env, farm, ITEM_A), findFarmItem(env, farm, ITEM_B)]);
  if (!a || !b) throw new Error('The test items are missing. Run stage 2 first.');
  return { a, b };
}

/** Cancel a test order, if it is one and is not paid. */
async function cancelTestOrder(env: Env, ctx: ToolContext, id: string) {
  try {
    const o = await getOrder(env, id);
    if (!isTestOrder(o)) { console.log(`WARN  Left order ${o.reference_id ?? id}: not a test order`); return; }
    if (o.state === 'CANCELED') return;
    if (orderPaid(o)) { console.log(`WARN  Order ${o.reference_id ?? id} is paid: refund it in the Square Dashboard instead`); return; }
    const res = await squareOrderUpdate({ order_id: id, status: 'cancelled' }, ctx) as Record<string, any>;
    const after = await getOrder(env, id);
    console.log(`${after.state === 'CANCELED' ? 'done' : 'WARN'}  Order ${after.reference_id ?? id} ${after.state === 'CANCELED' ? 'cancelled' : `not cancelled (${res.error ?? after.state})`}`);
  } catch (err) {
    console.log(`WARN  Could not cancel order ${id}: ${err instanceof Error ? err.message : err}`);
  }
}

/** Order total including the per-order service fee, before check-in. */
const withService = (subtotal: number) => subtotal + Math.round(subtotal * SERVICE_PERCENT / 100);

// ── Stage 1: check only ──

async function stage1(env: Env, db: Firestore) {
  const loc = await locationOf(env);
  check(loc.status === 'ACTIVE', `1a. Square access works; location is "${loc.name}" (${loc.status})`, loc);
  const cat = (await squareRequest<{ objects?: Array<{ id: string; type: string; is_deleted?: boolean; category_data?: { name?: string } }> }>(env, 'POST', '/v2/catalog/batch-retrieve', { object_ids: [env.SQUARE_CATEGORY_ID] })).objects?.[0];
  check(cat?.type === 'CATEGORY' && !cat.is_deleted, `1a2. SQUARE_CATEGORY_ID is a Square category: "${cat?.category_data?.name ?? 'not found'}"`, env.SQUARE_CATEGORY_ID);
  check(!splitIds(env.SQUARE_FEE_TAX_IDS).length, '1b. Fees are untaxed (SQUARE_FEE_TAX_IDS is blank)', env.SQUARE_FEE_TAX_IDS);
  const blockIds = splitIds(env.SQUARE_EXEMPT_BLOCK_TAX_IDS);
  if (blockIds.length) {
    const found = await squareRequest<{ objects?: Array<{ id: string; type: string; tax_data?: { name?: string } }> }>(env, 'POST', '/v2/catalog/batch-retrieve', { object_ids: blockIds });
    const taxes = (found.objects ?? []).filter((o) => o.type === 'TAX');
    check(taxes.length === blockIds.length, `1c. Blocked tax ids are real Square taxes: ${taxes.map((t) => t.tax_data?.name ?? t.id).join(', ') || 'none found'}`, blockIds);
  } else {
    console.log('WARN  1c. SQUARE_EXEMPT_BLOCK_TAX_IDS is blank: orders still go in with no tax, but there is no backstop if Square adds one');
  }
  const [farms, rules] = await Promise.all([db.collection('farms').limit(1).get(), db.collection('fee_rules').get()]);
  check(!farms.empty, `1d. Firebase access works (project ${firebaseProject()})`);
  const real = rules.docs.filter((d) => !d.id.startsWith('prodtest-'));
  info(`1e. Fee rules in Firebase: ${real.length} (${real.filter((d) => d.data().active).length} active)${rules.size > real.length ? `, plus ${rules.size - real.length} test rule(s)` : ''}`);
  const testFarm = (await db.collection('farms').doc(FARM_ID).get()).exists;
  info(`1f. Test farm and buyer: ${testFarm ? 'set up (stage 2 done)' : 'not set up yet'}`);
  try {
    const run = await buildWeeklyPayout(db, env, new Date(), { save: false });
    const orders = run.farms.reduce((n, f) => n + f.orders.length, 0);
    check(true, `1g. Payout trial run (nothing saved): week ${run.week_start} to ${run.week_end}, ${run.farms.length} farm(s), ${orders} order(s), ${run.refunds_for_review.length} refund(s)`);
  } catch (err) {
    check(false, '1g. Payout trial run', err instanceof Error ? err.message : err);
  }
  info(`1h. Texts: ${realSendsAllowed(env) ? `real, only to ${env.SEND_ALLOWLIST.split(',').filter((s) => s.trim()).length} allowlisted recipient(s)` : 'simulated (none sent)'}`);
  const later = ['PROD_TEST_PHONE', 'PROD_TEST_EMAIL', 'PROD_TEST_ITEM_PRICE_CENTS', 'PROD_TEST_MAX_ORDER_CENTS'].filter((k) => !(process.env[k] ?? '').trim());
  if (later.length) console.log(`WARN  1i. Needed before stage 2: ${later.join(', ')}`);
  else info('1i. Settings for stages 2 to 5 are filled in');
}

// ── Stage 2: setup ──

async function stage2(env: Env, db: Firestore, s: TestSettings) {
  const vendors = await squareRequest<{ vendors?: Array<{ id: string }> }>(env, 'POST', '/v2/vendors/search', { filter: { name: [FARM_NAME] } });
  const vendorId = vendors.vendors?.[0]?.id ?? (await squareRequest<{ vendor: { id: string } }>(env, 'POST', '/v2/vendors/create', {
    idempotency_key: idempotencyKey('prodtest-vendor', FARM_NAME),
    vendor: { name: FARM_NAME, note: 'FarmLink production test farm. Not a real farm.' },
  })).vendor.id;
  check(!!vendorId, `2a. Square vendor "${FARM_NAME}"`);

  const customers = await squareRequest<{ customers?: Array<{ id: string }> }>(env, 'POST', '/v2/customers/search', { query: { filter: { reference_id: { exact: BUYER_ID } } } });
  const customerId = customers.customers?.[0]?.id ?? (await squareRequest<{ customer: { id: string } }>(env, 'POST', '/v2/customers', {
    idempotency_key: idempotencyKey('prodtest-customer', BUYER_ID),
    company_name: BUYER_NAME, email_address: s.email, phone_number: s.phone, reference_id: BUYER_ID,
    note: 'FarmLink production test buyer. Not a real customer.',
  })).customer.id;
  check(!!customerId, `2b. Square customer "${BUYER_NAME}"`);

  const now = new Date();
  // Users carry no phone or email, so they can never be confused with a real sign-in.
  await setTestDoc(db, 'users', FARM_USER, { name: 'Test Farmer', phone: null, email: null, role: 'farmer', created_at: now, updated_at: now });
  await setTestDoc(db, 'users', BUYER_USER, { name: 'Test Buyer', phone: null, email: null, role: 'market', created_at: now, updated_at: now });
  // Inactive, so they never show in the app's farm or buyer directory.
  await setTestDoc(db, 'farms', FARM_ID, {
    user_id: FARM_USER, name: FARM_NAME, phone: s.phone, location: 'Little Rock, AR', active: false,
    square_vendor_id: vendorId, created_at: now, updated_at: now,
  });
  await setTestDoc(db, 'markets', BUYER_ID, {
    user_id: BUYER_USER, name: BUYER_NAME, type: 'restaurant', phone: s.phone, location: 'Little Rock, AR', delivery_pref: 'pickup', active: false,
    square_customer_id: customerId,
    // A test record, not a real certificate.
    tax_exempt: { status: 'exempt_resale', certificate_type: 'ST-391', signed_date: now.toISOString().slice(0, 10), verified_at: now, verified_by: 'prod-test (not a real certificate)', last_order_at: null },
    // Delivery test orders use the depot's own address.
    physical_address: { street: DEPOT.street, city: DEPOT.city, state: 'AR', zip: DEPOT.zip },
    created_at: now, updated_at: now,
  });
  check(true, '2c. Test farm, buyer and users saved in Firebase (marked test, hidden from the directory)');

  const unitId = await resolveUnitId(env, 'lb');
  for (const name of [ITEM_A, ITEM_B]) {
    const farm = { name: FARM_NAME, vendorId };
    const item = (await findFarmItem(env, farm, name)) ?? await createFarmItem(env, { farmName: FARM_NAME, vendorId, productName: name, price: s.priceCents / 100, unitId, key: `prodtest|${name}` });
    const count = await receiveStock(env, item.variation_id, STOCK_EACH, `prodtest|stock|${name}|${now.toISOString().slice(0, 10)}`);
    check(item.price === s.priceCents / 100 && item.category_ids.includes(env.SQUARE_CATEGORY_ID), `2d. Item "${FARM_NAME} - ${name}" at ${money(s.priceCents)} per lb, in the Wholesale category at this location, ${count ?? '?'} in stock`, item);
  }

  const rule = { payer: 'buyer', buyer_id: BUYER_ID, farm_id: null, effective_from: '2020-01-01', effective_to: null, active: true, is_test: true };
  await db.collection('fee_rules').doc(FEE_SERVICE).set({ ...rule, name: 'Service fee (test)', code: FEE_SERVICE, percent: SERVICE_PERCENT, flat_cents: null, applies_to: 'all', per: 'order' });
  await db.collection('fee_rules').doc(FEE_DELIVERY).set({ ...rule, name: 'Delivery fee (test)', code: FEE_DELIVERY, percent: null, flat_cents: DELIVERY_CENTS, applies_to: 'delivery', per: 'buyer_delivery_day' });
  check(true, `2e. Test fee rules for the test buyer only: ${SERVICE_PERCENT}% service, ${money(DELIVERY_CENTS)} delivery`);
}

// ── Stage 3: order flow, then cancel ──

async function stage3(env: Env, db: Firestore, s: TestSettings) {
  const { farm, buyer } = await testParties(db);
  const { a, b } = await testItems(env, farm.square_vendor_id);
  const p = s.priceCents;
  const largest = Math.max(withService(5 * p), withService(2 * p) + DELIVERY_CENTS, withService(p) + DELIVERY_CENTS);
  if (largest > s.capCents) throw new Error(`The largest stage 3 order would be ${money(largest)}, over PROD_TEST_MAX_ORDER_CENTS (${money(s.capCents)}). Nothing was changed.`);

  const ctx = (userId: string, step: string): ToolContext => ({ db, env, userId, phone: s.phone, messageId: `prodtest-${Date.now()}-${step}` });
  const orderIds: string[] = [];
  const blockIds = splitIds(env.SQUARE_EXEMPT_BLOCK_TAX_IDS);
  const underCap = async (id: string, label: string) => {
    const total = (await rawOrder(env, id)).total_money?.amount ?? 0;
    const ok = total <= s.capCents;
    check(ok, `${label}: total ${money(total)} is within the ${money(s.capCents)} cap`);
    if (!ok) throw new Error('Order over the cap. Cancelling and stopping.');
  };

  try {
    // 1. No certificate: blocked
    await db.collection('markets').doc(BUYER_ID).update({ tax_exempt: FieldValue.delete() });
    const blocked = await squareOrderCreate({ farm_id: FARM_ID, market_id: BUYER_ID, items: [{ inventory_id: a.variation_id, quantity: 1 }] }, ctx(BUYER_USER, 'blocked')) as Record<string, any>;
    check(blocked.error === 'tax_certificate_missing', '3.1 Buyer with no tax certificate cannot order', blocked);
    await db.collection('markets').doc(BUYER_ID).update({ tax_exempt: buyer.tax_exempt });

    // 2. Delivery order
    const created = await squareOrderCreate({
      farm_id: FARM_ID, market_id: BUYER_ID, fulfillment: 'delivery',
      items: [{ inventory_id: a.variation_id, quantity: 3 }, { inventory_id: b.variation_id, quantity: 2 }],
      notes: 'FarmLink production test',
    }, ctx(BUYER_USER, 'order1')) as Record<string, any>;
    check(created.success === true, '3.2 Delivery order created', created);
    if (!created.success) return;
    orderIds.push(created.order_id);
    await underCap(created.order_id, '3.2a');
    let o1 = await rawOrder(env, created.order_id);
    check((o1.reference_id ?? '').startsWith('TEST-') && o1.metadata?.test === 'true', `3.2b Order ${o1.reference_id} is numbered TEST- and tagged test`, { ref: o1.reference_id, metadata: o1.metadata });
    check(o1.fulfillments?.[0]?.type === 'DELIVERY', '3.2c Square order is a DELIVERY', o1.fulfillments?.[0]?.type);
    check(o1.pricing_options?.auto_apply_taxes === false, '3.2d Auto-apply taxes is off', o1.pricing_options);
    check((o1.total_tax_money?.amount ?? 0) === 0, '3.2e No tax on the order', o1.total_tax_money);
    if (blockIds.length) {
      const allBlocked = (o1.line_items ?? []).every((li: any) => blockIds.every((id) => (li.pricing_blocklists?.blocked_taxes ?? []).some((t: any) => t.tax_catalog_object_id === id)));
      check(allBlocked, '3.2f Every line blocks the seller taxes', (o1.line_items ?? []).map((li: any) => li.pricing_blocklists));
    } else {
      console.log('SKIP  3.2f Blocked taxes (SQUARE_EXEMPT_BLOCK_TAX_IDS is blank)');
    }
    const serviceUid = `fee-${FEE_SERVICE}-pct`;
    const deliveryUid = `fee-${FEE_DELIVERY}-flat`;
    check((o1.service_charges ?? []).some((sc: any) => sc.uid === serviceUid), '3.2g Per-order service fee is on the order', o1.service_charges);
    check(!(o1.service_charges ?? []).some((sc: any) => sc.uid === deliveryUid), '3.2h Delivery fee waits for check-in', o1.service_charges);
    const terms = (await db.collection('wholesale_orders').doc(created.order_id).get()).data();
    check(terms?.is_test === true && terms?.fulfillment === 'delivery', '3.2i Order terms saved and marked test', terms);

    // 3. Confirm: no invoice yet
    const confirmed = await squareOrderUpdate({ order_id: created.order_id, status: 'confirmed' }, ctx(FARM_USER, 'confirm1')) as Record<string, any>;
    o1 = await rawOrder(env, created.order_id);
    check(confirmed.success === true && !o1.metadata?.invoice_id, '3.3 Confirming does not invoice', confirmed);

    // 4. Check-in: tomatoes 3 → 2, squash 2 → 0
    const checkedIn = await squareOrderUpdate({
      order_id: created.order_id, status: 'in_transit',
      received_items: [{ inventory_id: a.variation_id, quantity: 2 }, { inventory_id: b.variation_id, quantity: 0 }],
    }, ctx(FARM_USER, 'checkin1')) as Record<string, any>;
    check(checkedIn.success === true && !checkedIn.invoice_error, '3.4 Check-in succeeded', checkedIn);
    o1 = await rawOrder(env, created.order_id);
    const lines = o1.line_items ?? [];
    check(lines.length === 1 && lines[0].catalog_object_id === a.variation_id && lines[0].quantity === '2', '3.4a Short item fixed and missing item removed', lines.map((l: any) => [l.name, l.quantity]));
    check((o1.service_charges ?? []).find((sc: any) => sc.uid === deliveryUid)?.amount_money?.amount === DELIVERY_CENTS, '3.4b Delivery fee added at check-in', o1.service_charges);
    const expected = withService(2 * p) + DELIVERY_CENTS;
    check((o1.total_tax_money?.amount ?? 0) === 0 && o1.total_money?.amount === expected, `3.4c Total is ${money(expected)} with no tax`, { total: o1.total_money, tax: o1.total_tax_money });
    const invoice = o1.metadata?.invoice_id ? await getInvoice(env, o1.metadata.invoice_id) : undefined;
    check(invoice?.status === 'UNPAID', '3.4d Invoice created and published at check-in (Square emails no one)', invoice ?? o1.metadata);

    // 5. Second order the same day: no second delivery fee
    const second = await squareOrderCreate({ farm_id: FARM_ID, market_id: BUYER_ID, fulfillment: 'delivery', items: [{ inventory_id: a.variation_id, quantity: 1 }] }, ctx(BUYER_USER, 'order2')) as Record<string, any>;
    check(second.success === true, '3.5 Second delivery order created', second);
    if (second.success) {
      orderIds.push(second.order_id);
      await underCap(second.order_id, '3.5a');
      const sameDay = (await db.collection('wholesale_orders').doc(second.order_id).get()).data()?.delivery_day === terms?.delivery_day;
      await squareOrderUpdate({ order_id: second.order_id, status: 'confirmed' }, ctx(FARM_USER, 'confirm2'));
      await squareOrderUpdate({ order_id: second.order_id, status: 'in_transit' }, ctx(FARM_USER, 'checkin2'));
      const o2 = await rawOrder(env, second.order_id);
      if (sameDay) check(!(o2.service_charges ?? []).some((sc: any) => sc.uid === deliveryUid), '3.5b No second delivery fee the same day', o2.service_charges);
      else console.log('NOTE  3.5b The two orders landed on different delivery days (run near midnight), so this does not apply.');
      check(!!o2.metadata?.invoice_id, '3.5c Second order invoiced at check-in', o2.metadata);
    }
  } finally {
    for (const id of orderIds) await cancelTestOrder(env, ctx(FARM_USER, `cancel-${id}`), id);
    const dayFees = await db.collection('delivery_day_fees').where('buyer_id', '==', BUYER_ID).get();
    await Promise.all(dayFees.docs.map((d) => d.ref.delete()));
    const after = await db.collection('markets').doc(BUYER_ID).get();
    if (!after.data()?.tax_exempt) await db.collection('markets').doc(BUYER_ID).update({ tax_exempt: buyer.tax_exempt });
  }
}

// ── Stage 4: one paid order ──

async function stage4(env: Env, db: Firestore, s: TestSettings, afterPay: boolean) {
  const { farm } = await testParties(db);
  const ctx = (userId: string, step: string): ToolContext => ({ db, env, userId, phone: s.phone, messageId: `prodtest-${Date.now()}-${step}` });
  const state = readState();

  if (!afterPay) {
    if (state.paid_order_id) {
      const o = await getOrder(env, state.paid_order_id);
      if (o.state === 'OPEN') throw new Error(`Test order ${o.reference_id} is still open. Pay it, then run with --after-pay (or run stage 5 to cancel it).`);
    }
    const expected = withService(s.priceCents);
    if (expected > s.capCents) throw new Error(`This order would be ${money(expected)}, over PROD_TEST_MAX_ORDER_CENTS (${money(s.capCents)}). Nothing was changed.`);
    const { a } = await testItems(env, farm.square_vendor_id);
    const created = await squareOrderCreate({ farm_id: FARM_ID, market_id: BUYER_ID, fulfillment: 'pickup', items: [{ inventory_id: a.variation_id, quantity: 1 }], notes: 'FarmLink production test (paid)' }, ctx(BUYER_USER, 'paid')) as Record<string, any>;
    check(created.success === true, '4.1 Pickup order created', created);
    if (!created.success) return;
    writeState({ paid_order_id: created.order_id });
    let o = await rawOrder(env, created.order_id);
    if ((o.total_money?.amount ?? 0) > s.capCents) {
      await cancelTestOrder(env, ctx(FARM_USER, 'cancel-over'), created.order_id);
      throw new Error(`Order total ${money(o.total_money?.amount ?? 0)} is over the cap. Cancelled.`);
    }
    await squareOrderUpdate({ order_id: created.order_id, status: 'confirmed' }, ctx(FARM_USER, 'paid-confirm'));
    const checkedIn = await squareOrderUpdate({ order_id: created.order_id, status: 'in_transit' }, ctx(FARM_USER, 'paid-checkin')) as Record<string, any>;
    o = await rawOrder(env, created.order_id);
    const invoice = o.metadata?.invoice_id ? await getInvoice(env, o.metadata.invoice_id) : undefined;
    check(checkedIn.success === true && invoice?.status === 'UNPAID' && o.total_money?.amount === expected, `4.2 Order ${o.reference_id} checked in and invoiced for ${money(expected)}`, { checkedIn, invoice, total: o.total_money });
    if (invoice?.public_url) {
      console.log(`\nNEXT  Pay this invoice with your own card:\n      ${invoice.public_url}\n      Then run: npm run prod:wholesale -- --stage=4 --after-pay`);
    }
    return;
  }

  if (!state.paid_order_id) throw new Error('No stage 4 order on record. Run stage 4 without --after-pay first.');
  let o = await getOrder(env, state.paid_order_id);
  if (!isTestOrder(o)) throw new Error('The saved order is not a test order. Stopping.');
  if (!orderPaid(o)) throw new Error(`Order ${o.reference_id} is not paid yet. Pay the invoice, then run this again.`);
  check(true, `4.3 Order ${o.reference_id} is paid`);
  if (o.state !== 'COMPLETED') {
    await squareOrderUpdate({ order_id: o.id, status: 'delivered' }, ctx(FARM_USER, 'paid-pickup'));
    o = await getOrder(env, o.id);
  }
  check(o.state === 'COMPLETED', '4.4 Picked up and closed in Square', o.state);

  // The Tuesday after today pays the week that holds today.
  const nextRun = new Date(Date.now() + 7 * 86400000);
  const testRun = await buildWeeklyPayout(db, env, nextRun, { save: false, orders: 'test' });
  const line = testRun.farms.flatMap((f) => f.orders).find((x) => x.order_id === o.id);
  check(line?.gross === s.priceCents / 100 && line?.net === line?.gross, `4.5 Payout trial run (test orders only, nothing saved) shows ${o.reference_id}: gross ${line ? `$${line.gross.toFixed(2)}` : 'missing'}, buyer fees not deducted`, line);
  const liveRun = await buildWeeklyPayout(db, env, nextRun, { save: false });
  check(!liveRun.farms.some((f) => f.orders.some((x) => x.order_id === o.id)), '4.6 The real payout leaves the test order out');
  console.log(`\nNEXT  Refund ${o.reference_id} in the Square Dashboard (Orders, open it, Issue refund). Square may keep its processing fee [check].`);
}

// ── Stage 5: cleanup ──

async function stage5(env: Env, db: Firestore, s: TestSettings) {
  const farmDoc = (await db.collection('farms').doc(FARM_ID).get()).data();
  const ctx: ToolContext = { db, env, userId: FARM_USER, phone: s.phone, messageId: `prodtest-${Date.now()}-cleanup` };

  for (const o of await searchOrders(env, { states: ['OPEN'] })) {
    if (isTestOrder(o) && o.metadata?.farm_id === FARM_ID) await cancelTestOrder(env, ctx, o.id);
  }

  if (farmDoc?.is_test && farmDoc.square_vendor_id) {
    const items = await listFarmItems(env, { name: FARM_NAME, vendorId: farmDoc.square_vendor_id });
    for (const item of items) {
      await squareRequest(env, 'POST', '/v2/inventory/changes/batch-create', {
        idempotency_key: idempotencyKey('prodtest-zero', item.variation_id, String(Date.now())),
        changes: [{ type: 'PHYSICAL_COUNT', physical_count: { catalog_object_id: item.variation_id, state: 'IN_STOCK', location_id: env.SQUARE_LOCATION_ID, quantity: '0', occurred_at: new Date().toISOString() } }],
      });
      const current = await squareRequest<{ object: Record<string, any> }>(env, 'GET', `/v2/catalog/object/${encodeURIComponent(item.item_id)}`);
      await squareRequest(env, 'POST', '/v2/catalog/object', {
        idempotency_key: idempotencyKey('prodtest-archive', item.item_id, String(current.object.version)),
        object: { ...current.object, item_data: { ...current.object.item_data, is_archived: true } },
      });
      console.log(`done  Item "${FARM_NAME} - ${item.product_name}": stock set to 0 and archived`);
    }
    const vendor = await squareRequest<{ vendor: { id: string; version: number; status: string } }>(env, 'GET', `/v2/vendors/${encodeURIComponent(farmDoc.square_vendor_id)}`);
    if (vendor.vendor.status !== 'INACTIVE') {
      await squareRequest(env, 'PUT', `/v2/vendors/${encodeURIComponent(vendor.vendor.id)}`, {
        idempotency_key: idempotencyKey('prodtest-vendor-off', vendor.vendor.id, String(vendor.vendor.version)),
        vendor: { id: vendor.vendor.id, version: vendor.vendor.version, name: FARM_NAME, status: 'INACTIVE' },
      });
    }
    console.log(`done  Square vendor "${FARM_NAME}" set to inactive`);
  }

  const terms = await db.collection('wholesale_orders').where('farm_id', '==', FARM_ID).get();
  for (const d of terms.docs) {
    if (d.data().is_test !== true) continue;
    await db.collection('order_notifications').doc(d.id).delete();
    await d.ref.delete();
  }
  const dayFees = await db.collection('delivery_day_fees').where('buyer_id', '==', BUYER_ID).get();
  await Promise.all(dayFees.docs.map((d) => d.ref.delete()));
  for (const id of [FEE_SERVICE, FEE_DELIVERY]) await deleteTestDoc(db, 'fee_rules', id);
  await deleteTestDoc(db, 'farms', FARM_ID);
  await deleteTestDoc(db, 'markets', BUYER_ID);
  await deleteTestDoc(db, 'users', FARM_USER);
  await deleteTestDoc(db, 'users', BUYER_USER);
  if (fs.existsSync(STATE_FILE)) fs.unlinkSync(STATE_FILE);
  console.log(`done  Firebase test records removed (${terms.size} test order record(s))`);
  console.log(`NOTE  The Square customer "${BUYER_NAME}" stays, with its test order history. Delete it in the Square Dashboard if you like.`);
}

// ── Main ──

async function main() {
  const stageArg = process.argv.find((a) => a.startsWith('--stage='));
  const stage = Number(stageArg?.split('=')[1]);
  const afterPay = process.argv.includes('--after-pay');
  if (![1, 2, 3, 4, 5].includes(stage)) throw new Error('Pick a stage: npm run prod:wholesale -- --stage=1 (1 to 5).');

  const env = getEnv();
  guardEnvironment(env);
  const s = settings(stage);
  const db = getDb();

  const names: Record<number, string> = {
    2: 'Set up the test farm, buyer, items and test fee rules',
    3: 'Order flow on test records, then cancel both orders',
    4: afterPay ? 'Close the paid test order and run a payout trial' : `Create one test order to pay with your own card (about ${money(withService(s.priceCents))})`,
    5: 'Clean up: cancel open test orders, archive test items, remove Firebase test records',
  };
  console.log(`FarmLink production test, stage ${stage}${afterPay ? ' (after pay)' : ''}`);
  if (stage === 1) console.log('Check only. Nothing is changed.\n');
  else await confirm(env, names[stage]);

  if (stage === 1) await stage1(env, db);
  if (stage === 2) await stage2(env, db, s);
  if (stage === 3) await stage3(env, db, s);
  if (stage === 4) await stage4(env, db, s, afterPay);
  if (stage === 5) await stage5(env, db, s);

  console.log(failures ? `\n${failures} check(s) failed.` : `\nStage ${stage} passed.`);
}

main().then(() => process.exit(failures ? 1 : 0)).catch((err) => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
