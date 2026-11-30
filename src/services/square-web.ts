import { v4 as uuid } from 'uuid';
import type { Firestore } from 'firebase-admin/firestore';
import type { Env } from '../config/env.js';
import type { AuthUser } from '../middleware/rbac.js';
import { linked, squareStockRows, type LinkedFarm, type StockRow } from '../tools/inventory-square.js';
import { squareOrderPickup, squareOrderQuery, squareOrderUpdate, summary } from '../tools/orders-square.js';
import { orderStatus } from './order-notify.js';
import { centralDay } from '../utils/central-time.js';
import { classifyFreshness, validateHarvestDate } from '../utils/freshness.js';
import {
  archiveItem, committedQuantities, getOrder, getStockCounts, searchOrders, setStockCount, setVariationPrice, squareRequest,
  SquareError, type FarmItem, type SquareVariation,
} from './square.js';

/**
 * The website's stock and order pages, read from and written to Square.
 *
 * The text tools already work on Square; these give the web routes the same
 * data in the shapes the dashboard was built for. A listing's id is its Square
 * variation id and an order's id is its Square order id. Harvest dates and
 * produce photos stay in the app DB, because Square has no place for them.
 */

export class WebError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

/** Send a WebError as its status; anything else goes to the normal error handler. */
export function sendWebError(reply: { status(code: number): { send(body: unknown): unknown } }, err: unknown) {
  if (err instanceof WebError) return reply.status(err.statusCode).send({ error: err.message, message: err.message });
  throw err;
}

type Row = StockRow & Record<string, unknown>;

function withFreshness(row: StockRow): Row {
  return { ...row, category: '', ...(classifyFreshness(row.harvest_date, undefined, row.product_name) || {}) };
}

const byListedDesc = (a: StockRow, b: StockRow) => (b.listed_at ?? '').localeCompare(a.listed_at ?? '');

async function linkedFarm(db: Firestore, farmId: string): Promise<LinkedFarm | null> {
  const doc = await db.collection('farms').doc(farmId).get();
  return doc.exists ? linked(doc.id, doc.data()!) : null;
}

// ---- Stock ----

/** A farm's own listings, sold-out ones included. */
export async function farmStock(db: Firestore, env: Env, farmId: string) {
  const farm = await linkedFarm(db, farmId);
  if (!farm) return { inventory: [] };
  const rows = await squareStockRows(db, env, [farm], { includeEmpty: true });
  return { inventory: rows.sort(byListedDesc).map(withFreshness) };
}

/** What a buyer can order: in-stock listings of the farms it is connected to. */
export async function marketAvailable(db: Firestore, env: Env, marketId: string) {
  const rels = await db.collection('farm_market_rels').where('market_id', '==', marketId).get();
  const farmIds = rels.docs.filter((d) => d.data().active).map((d) => d.data().farm_id as string);
  const farms = (await Promise.all(farmIds.map((id) => linkedFarm(db, id)))).filter((f): f is LinkedFarm => !!f);
  const rows = await squareStockRows(db, env, farms);
  return { inventory: rows.map(withFreshness) };
}

/** Every farm's listings (admin view and public read). */
export async function allStock(db: Firestore, env: Env, filter: { farm_id?: string; status?: string }) {
  let farms: LinkedFarm[];
  if (filter.farm_id) {
    const f = await linkedFarm(db, filter.farm_id);
    farms = f ? [f] : [];
  } else {
    const all = await db.collection('farms').get();
    farms = all.docs.map((d) => linked(d.id, d.data())).filter((f): f is LinkedFarm => !!f);
  }
  const rows = await squareStockRows(db, env, farms, { includeEmpty: true });
  return {
    inventory: rows
      .filter((r) => !filter.status || r.status === filter.status)
      .sort(byListedDesc)
      .map(withFreshness),
  };
}

/** Load a listing and check that the signed-in user may change it. */
async function ownedListing(db: Firestore, env: Env, user: AuthUser, variationId: string) {
  let variation: SquareVariation;
  try {
    variation = (await squareRequest<{ object: SquareVariation }>(env, 'GET', `/v2/catalog/object/${encodeURIComponent(variationId)}`)).object;
  } catch (err) {
    if (err instanceof SquareError && err.status === 404) throw new WebError(404, 'Listing not found');
    throw err;
  }
  const vendorIds = (variation.item_variation_data.item_variation_vendor_infos ?? [])
    .map((i) => i.item_variation_vendor_info_data?.vendor_id)
    .filter((v): v is string => !!v);
  if (vendorIds.length === 0) throw new WebError(404, 'Listing not found');

  const farmSnap = await db.collection('farms').where('square_vendor_id', 'in', vendorIds).limit(1).get();
  if (farmSnap.empty) throw new WebError(404, 'Listing not found');
  const farmId = farmSnap.docs[0].id;
  if (user.role !== 'admin' && farmSnap.docs[0].data().user_id !== user.id) {
    throw new WebError(403, 'Forbidden: you do not own this farm');
  }
  const item: FarmItem = {
    item_id: variation.item_variation_data.item_id ?? '',
    variation_id: variation.id,
    variation_version: variation.version,
    product_name: variation.item_variation_data.name ?? '',
    price: variation.item_variation_data.price_money ? variation.item_variation_data.price_money.amount / 100 : null,
    measurement_unit_id: variation.item_variation_data.measurement_unit_id ?? null,
    category_ids: [],
  };
  return { item, farmId };
}

/**
 * A farm's edit on the website: stock left, price, harvest date or photo.
 * "Stock left" is what buyers can still order, so the depot count is set to
 * that plus what open orders have already promised.
 */
export async function updateListing(db: Firestore, env: Env, user: AuthUser, variationId: string, body: Record<string, unknown>) {
  const { item, farmId } = await ownedListing(db, env, user, variationId);
  const key = uuid();

  const remaining = body.remaining ?? (body.status === 'sold' ? 0 : undefined);
  if (remaining !== undefined && remaining !== null) {
    const r = Number(remaining);
    if (!Number.isFinite(r) || r < 0) throw new WebError(400, 'Stock left must be zero or more.');
    const committed = (await committedQuantities(env)).get(item.variation_id) ?? 0;
    await setStockCount(env, item.variation_id, r + committed, key);
  }

  if (body.price !== undefined && body.price !== null) {
    const p = Number(body.price);
    if (!(p > 0)) throw new WebError(400, 'Price must be above zero.');
    if (p !== item.price) await setVariationPrice(env, item, p, key);
  }

  if (body.harvest_date) {
    const v = validateHarvestDate(String(body.harvest_date));
    if (!v.ok) throw new WebError(400, v.message);
    const lots = await db.collection('harvest_lots').where('square_variation_id', '==', item.variation_id).get();
    const latest = lots.docs
      .map((d) => ({ ref: d.ref, listed: String(d.data().listed_at?.toDate?.()?.toISOString?.() ?? d.data().listed_at ?? '') }))
      .sort((a, b) => b.listed.localeCompare(a.listed))[0];
    if (latest) await latest.ref.update({ harvest_date: v.date });
    else {
      await db.collection('harvest_lots').doc(uuid()).create({
        farm_id: farmId, square_item_id: item.item_id, square_variation_id: item.variation_id,
        product_name: item.product_name, quantity: 0, harvest_date: v.date, listed_at: new Date(), message_id: null,
      });
    }
  }

  if (body.image_url !== undefined) {
    await db.collection('listing_photos').doc(item.variation_id).set(
      { farm_id: farmId, image_url: body.image_url || null, updated_at: new Date() },
      { merge: true },
    );
  }

  return { success: true, id: item.variation_id };
}

/**
 * Remove a listing: stock goes to zero and the Square item is archived, which
 * can be undone in the Square Dashboard. Refused while open orders include it.
 */
export async function removeListing(db: Firestore, env: Env, user: AuthUser, variationId: string) {
  const { item } = await ownedListing(db, env, user, variationId);
  const committed = (await committedQuantities(env)).get(item.variation_id) ?? 0;
  if (committed > 0) {
    throw new WebError(409, 'This item is on open orders. Finish or cancel those orders before removing it.');
  }
  const key = uuid();
  const inStock = (await getStockCounts(env, [item.variation_id])).get(item.variation_id) ?? 0;
  if (inStock !== 0) await setStockCount(env, item.variation_id, 0, key);
  if (item.item_id) await archiveItem(env, item.item_id, key);
}

// ---- Orders ----

/** Orders for a farm or a buyer, newest first (up to 50). */
export async function webOrders(db: Firestore, env: Env, filter: { farm_id?: string; market_id?: string; status?: string }) {
  const res = await squareOrderQuery({ ...filter, limit: 50 }, { db, env, phone: '' });
  return {
    orders: res.orders.map((o) => ({ ...o, created_at: o.order_date })),
  };
}

/** One order with its lines, for the order sheet. */
export async function webOrderDetail(db: Firestore, env: Env, user: AuthUser, orderId: string) {
  let order;
  try {
    order = await getOrder(env, orderId);
  } catch (err) {
    if (err instanceof SquareError && err.status === 404) throw new WebError(404, 'Order not found');
    throw err;
  }
  const farmId = order.metadata?.farm_id;
  const buyerId = order.metadata?.buyer_id;
  if (!farmId || !buyerId) throw new WebError(404, 'Order not found');
  if (user.role !== 'admin' && user.farmId !== farmId && user.marketId !== buyerId) {
    throw new WebError(403, 'Forbidden: you are not a party to this order');
  }

  const [farmDoc, marketDoc] = await Promise.all([
    db.collection('farms').doc(farmId).get(),
    db.collection('markets').doc(buyerId).get(),
  ]);
  const farm = farmDoc.data() ?? {};
  const market = marketDoc.data() ?? {};
  const s = summary(order);
  return {
    ...s,
    farm_id: farmId,
    market_id: buyerId,
    farm_name: farm.name ?? 'Unknown',
    farm_location: farm.location,
    market_name: market.name ?? 'Unknown',
    market_location: market.location,
    delivery_pref: s.fulfillment,
    created_at: s.order_date,
    // The buyer's day, and how the order reaches Little Farm Stop.
    buyer_day: s.scheduled_at ? centralDay(new Date(s.scheduled_at)) : null,
    dropoff_day: order.metadata?.dropoff_day ?? null,
    pickup_day: s.farm_pickup ? order.metadata?.pickup_day ?? null : null,
    can_choose_pickup:
      (user.role === 'admin' || user.farmId === farmId) &&
      ['pending', 'confirmed'].includes(s.status) &&
      !order.metadata?.invoice_id,
    items: (order.line_items ?? []).map((li) => ({
      id: li.uid,
      inventory_id: li.catalog_object_id ?? null,
      product_name: li.name ?? '',
      quantity: Number(li.quantity),
      unit_price: (li.base_price_money?.amount ?? 0) / 100,
    })),
  };
}

/** A status change from the order sheet, with the same rules and texts as by text message. */
export async function webOrderStatus(db: Firestore, env: Env, user: AuthUser, orderId: string, status: string) {
  const res = await squareOrderUpdate({ order_id: orderId, status }, { db, env, userId: user.id, phone: user.phone ?? '' });
  if ('error' in res && res.error) {
    const code = res.error === 'not_allowed' ? 403 : res.error === 'No fields to update' ? 400 : 409;
    throw new WebError(code, (res as { message?: string }).message ?? String(res.error));
  }
  return res;
}

// ---- Farm and buyer lists ----

export interface OrderRow {
  id: string; farm_id: string; market_id: string; status: string; total: number;
  order_number: string; order_date: string | null; created_at: string | null;
}

/**
 * FarmLink orders from Square as plain rows, for the per-farm and per-buyer
 * counts on the farm and buyer lists. Pass a buyer to read only its orders.
 */
export async function squareOrderRows(db: Firestore, env: Env, by: { farmId?: string; marketId?: string }): Promise<OrderRow[]> {
  let customerId: string | undefined;
  if (by.marketId) {
    customerId = (await db.collection('markets').doc(by.marketId).get()).data()?.square_customer_id;
    if (!customerId) return [];
  }
  return (await searchOrders(env, { customerId }))
    .filter((o) => o.metadata?.farm_id && o.metadata?.buyer_id)
    .filter((o) => !by.farmId || o.metadata!.farm_id === by.farmId)
    .map((o) => {
      const s = summary(o);
      return {
        id: s.id, farm_id: o.metadata!.farm_id, market_id: o.metadata!.buyer_id, status: s.status, total: s.total,
        order_number: s.order_number, order_date: s.order_date, created_at: s.order_date,
      };
    });
}

/** In-stock listing count per farm, for a buyer's list of farms. */
export async function availableCounts(db: Firestore, env: Env, farmIds: string[]): Promise<Map<string, number>> {
  const farms = (await Promise.all(farmIds.map((id) => linkedFarm(db, id)))).filter((f): f is LinkedFarm => !!f);
  const out = new Map<string, number>();
  for (const r of await squareStockRows(db, env, farms)) out.set(r.farm_id, (out.get(r.farm_id) ?? 0) + 1);
  return out;
}

// ---- Drop-off, farm pickups and buyer deliveries ----

/** The farm's drop-off or pickup choice, from the order sheet. */
export async function webOrderPickup(db: Firestore, env: Env, user: AuthUser, orderId: string, pickup: boolean) {
  const res = await squareOrderPickup({ order_id: orderId, farm_pickup: pickup }, { db, env, userId: user.id, phone: user.phone ?? '' });
  if ('error' in res && res.error) throw new WebError(res.error === 'not_allowed' ? 403 : 409, res.message ?? String(res.error));
  return res;
}

function addressText(doc: FirebaseFirestore.DocumentData | undefined): string | null {
  const a = doc?.physical_address;
  if (a?.street && a?.city) return [a.street, a.city, a.state, a.zip].filter(Boolean).join(', ');
  return (doc?.location as string) || null;
}

/**
 * What moves on each day. Coming in: open orders not yet checked in at Little
 * Farm Stop, dropped off by the farm or collected by SJCA. Going out: open
 * delivery orders not yet delivered. An admin sees both; a farm sees its own
 * coming in and a buyer its own deliveries.
 */
export async function webDeliveries(db: Firestore, env: Env, user: AuthUser) {
  const admin = user.role === 'admin';
  const open = (await searchOrders(env, { states: ['OPEN'] })).filter((o) => o.metadata?.farm_id && o.metadata?.buyer_id && !o.metadata?.test);

  const cache = new Map<string, FirebaseFirestore.DocumentData | undefined>();
  const load = async (col: 'farms' | 'markets', id: string) => {
    const k = `${col}/${id}`;
    if (!cache.has(k)) cache.set(k, (await db.collection(col).doc(id).get()).data());
    return cache.get(k);
  };

  const comingIn = [];
  const buyerDeliveries = [];
  for (const o of open) {
    const s = summary(o);
    const farmId = o.metadata!.farm_id;
    const buyerId = o.metadata!.buyer_id;
    const status = orderStatus(o);
    const base = { order_id: o.id, order_number: s.order_number, status, total: s.total, items: s.items.length };

    // Not yet checked in at Little Farm Stop: the farm drops it off, or SJCA collects it.
    if (['pending', 'confirmed'].includes(status) && (admin || user.farmId === farmId)) {
      const pickup = o.metadata?.farm_pickup === 'requested';
      const farm = await load('farms', farmId);
      comingIn.push({
        ...base,
        how: pickup ? 'pickup' : 'dropoff',
        day: (pickup ? o.metadata?.pickup_day : o.metadata?.dropoff_day) ?? null,
        farm_id: farmId,
        farm_name: farm?.name ?? 'Unknown',
        farm_phone: admin ? farm?.phone ?? null : undefined,
        farm_address: pickup ? addressText(farm) : null,
      });
    }

    if (s.fulfillment === 'delivery' && ['pending', 'confirmed', 'in_transit'].includes(status) && (admin || user.marketId === buyerId)) {
      const buyer = await load('markets', buyerId);
      const farm = await load('farms', farmId);
      buyerDeliveries.push({
        ...base,
        day: s.scheduled_at ? centralDay(new Date(s.scheduled_at)) : null,
        scheduled_at: s.scheduled_at,
        buyer_id: buyerId,
        buyer_name: buyer?.name ?? 'Unknown',
        buyer_phone: admin ? buyer?.phone ?? null : undefined,
        buyer_address: addressText(buyer),
        farm_name: farm?.name ?? 'Unknown',
        // Ready to go out once checked in at the store.
        ready: status === 'in_transit',
      });
    }
  }

  const byDay = (a: { day: string | null }, b: { day: string | null }) => String(a.day ?? '9999').localeCompare(String(b.day ?? '9999'));
  comingIn.sort(byDay);
  buyerDeliveries.sort(byDay);
  return { coming_in: comingIn, going_out: buyerDeliveries };
}
