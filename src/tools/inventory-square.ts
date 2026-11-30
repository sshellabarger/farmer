import { v4 as uuid } from 'uuid';
import type { ToolContext } from './index.js';
import { validateHarvestDate } from '../utils/freshness.js';
import {
  committedQuantities, createFarmItem, findFarmItem, getStockCounts, idempotencyKey, listFarmItems, listUnits,
  receiveStock, resolveUnitId, setVariationPrice, unitLabel,
} from '../services/square.js';
import { ensureFarmVendor } from '../services/square-accounts.js';

/**
 * Square-backed inventory tools (handoff 04, build step 3).
 * Square holds the item, price and count. The app DB keeps only what Square
 * can't: one `harvest_lots` row per listing (harvest date), keyed by Square ids.
 */

export interface LinkedFarm { id: string; name: string; vendorId: string }

export function linked(id: string, data: FirebaseFirestore.DocumentData): LinkedFarm | null {
  return data.square_vendor_id ? { id, name: data.name, vendorId: data.square_vendor_id } : null;
}

function toDate(v: unknown): Date | null {
  if (!v) return null;
  if (v instanceof Date) return v;
  if (typeof (v as { toDate?: unknown }).toDate === 'function') return (v as { toDate(): Date }).toDate();
  const d = new Date(v as string);
  return isNaN(d.getTime()) ? null : d;
}

export async function squareInventoryAdd(input: Record<string, unknown>, ctx: ToolContext) {
  const { db, env, userId } = ctx;
  if (!userId) throw new Error('User not registered');

  const farmSnap = await db.collection('farms').where('user_id', '==', userId).limit(1).get();
  if (farmSnap.empty) throw new Error('No farm found for this user');
  const farmDoc = farmSnap.docs[0];
  let farm = linked(farmDoc.id, farmDoc.data());
  if (!farm) {
    // Farms that signed up before Square setup, or whose setup failed, get linked here.
    let vendorId: string | null = null;
    try {
      vendorId = await ensureFarmVendor(db, env, farmDoc.id, farmDoc.data());
    } catch (err) {
      console.error('Square vendor setup failed', farmDoc.id, err);
    }
    if (!vendorId) {
      return { error: 'farm_not_linked', message: 'This farm could not be set up as a vendor in Square yet. A FarmLink admin needs to check it before stock can be listed.' };
    }
    farm = { id: farmDoc.id, name: farmDoc.data().name, vendorId };
  }

  const productName = String(input.product).trim();
  const quantity = Number(input.quantity);
  const unit = String(input.unit).trim();
  const price = input.price === undefined || input.price === null ? undefined : Number(input.price);
  if (!productName || !(quantity > 0)) return { error: 'invalid_input', message: 'A product name and a quantity above zero are required.' };
  if (price !== undefined && !(price > 0)) return { error: 'invalid_input', message: 'Price must be above zero.' };

  let harvestDate = new Date();
  if (input.harvest_date) {
    const r = validateHarvestDate(input.harvest_date as string);
    if (!r.ok) return { error: 'invalid_harvest_date', message: r.message };
    harvestDate = r.date;
  }

  // One key per inbound message + product, so a carrier retry repeats nothing.
  const key = ctx.messageId ? `${ctx.messageId}|${farm.id}|${productName.toLowerCase()}` : uuid();

  let item = await findFarmItem(env, farm, productName);
  if (!item) {
    if (price === undefined) return { needs_price: true, product_name: productName, message: `What price per ${unit}?` };
    const unitId = await resolveUnitId(env, unit);
    item = await createFarmItem(env, { farmName: farm.name, vendorId: farm.vendorId, productName, price, unitId, key });
  } else if (price !== undefined && price !== item.price) {
    await setVariationPrice(env, item, price, key);
    item = { ...item, price };
  } else if (item.price === null) {
    return { needs_price: true, product_name: productName, message: `What price per ${unit}?` };
  }

  const inStock = await receiveStock(env, item.variation_id, quantity, key);

  const lotId = ctx.messageId ? idempotencyKey('lot', key) : uuid();
  await db.collection('harvest_lots').doc(lotId).create({
    farm_id: farm.id,
    square_item_id: item.item_id,
    square_variation_id: item.variation_id,
    product_name: item.product_name,
    quantity,
    harvest_date: harvestDate,
    listed_at: new Date(),
    message_id: ctx.messageId ?? null,
  }).catch((err: { code?: number | string }) => {
    // 6 = ALREADY_EXISTS: this message was already handled.
    if (err.code !== 6 && err.code !== 'already-exists') throw err;
  });

  return {
    success: true,
    inventory_id: lotId,
    square_variation_id: item.variation_id,
    product_name: item.product_name,
    quantity,
    unit,
    price: item.price,
    in_stock_now: inStock,
    harvest_date: harvestDate.toISOString().slice(0, 10),
    farm_name: farm.name,
    product_image_on_file: !!(await db.collection('listing_photos').doc(item.variation_id).get()).data()?.image_url,
  };
}

export async function squareInventoryQuery(input: Record<string, unknown>, ctx: ToolContext) {
  const { db, env, userId } = ctx;

  let farms: LinkedFarm[] = [];
  if (input.farm_id) {
    const doc = await db.collection('farms').doc(String(input.farm_id)).get();
    const f = doc.exists ? linked(doc.id, doc.data()!) : null;
    if (f) farms = [f];
  } else {
    const own = userId ? await db.collection('farms').where('user_id', '==', userId).limit(1).get() : null;
    if (own && !own.empty) {
      const f = linked(own.docs[0].id, own.docs[0].data());
      if (f) farms = [f];
    } else {
      const all = await db.collection('farms').get();
      farms = all.docs.map((d) => linked(d.id, d.data())).filter((f): f is LinkedFarm => !!f);
    }
  }

  const rows = await squareStockRows(db, env, farms, { search: input.search ? String(input.search) : undefined });
  const inventory = rows.map((r) => ({
    id: r.id, product_name: r.product_name, farm_name: r.farm_name, remaining: r.remaining,
    unit: r.unit, price: r.price, status: r.status, harvest_date: r.harvest_date,
  }));
  return { count: inventory.length, inventory };
}

export interface StockRow {
  id: string; // Square variation id
  item_id: string;
  farm_id: string;
  farm_name: string;
  product_name: string;
  quantity: number; // IN_STOCK at the depot
  remaining: number; // IN_STOCK minus what open orders have promised
  unit: string;
  price: number | null;
  status: 'available' | 'sold';
  harvest_date: string | null;
  listed_at: string | null;
  image_url: string | null;
}

/**
 * One row per Square listing of the given farms. Square holds the item, price
 * and count; harvest dates and photos come from the app DB. Sold-out rows are
 * left out unless `includeEmpty` (a farm's own list shows them).
 */
export async function squareStockRows(
  db: FirebaseFirestore.Firestore,
  env: ToolContext['env'],
  farms: LinkedFarm[],
  opts: { search?: string; includeEmpty?: boolean } = {},
): Promise<StockRow[]> {
  if (farms.length === 0) return [];
  const { search, includeEmpty } = opts;
  const perFarm = await Promise.all(farms.map(async (farm) => ({ farm, items: await listFarmItems(env, farm, search) })));
  const variationIds = perFarm.flatMap((p) => p.items.map((i) => i.variation_id));
  if (variationIds.length === 0) return [];

  // Square does not reserve stock for open orders, so subtract what they have promised.
  const [counts, units, committed] = await Promise.all([getStockCounts(env, variationIds), listUnits(env), committedQuantities(env)]);
  const unitById = new Map(units.map((u) => [u.id, unitLabel(u)]));

  const rows: StockRow[] = [];
  for (const { farm, items } of perFarm) {
    // Latest harvest date per variation, from the app DB (Square has no lots).
    const lots = await db.collection('harvest_lots').where('farm_id', '==', farm.id).get();
    const latest = new Map<string, { harvest: Date; listed: Date | null }>();
    for (const d of lots.docs) {
      const h = toDate(d.data().harvest_date);
      const vid = d.data().square_variation_id as string;
      if (h && (!latest.has(vid) || h > latest.get(vid)!.harvest)) latest.set(vid, { harvest: h, listed: toDate(d.data().listed_at) });
    }
    const photos = await listingPhotos(db, farm.id);
    for (const item of items) {
      const quantity = counts.get(item.variation_id) ?? 0;
      const remaining = quantity - (committed.get(item.variation_id) ?? 0);
      if (remaining <= 0 && !includeEmpty) continue;
      if (search && !item.product_name.toLowerCase().includes(search.toLowerCase())) continue;
      const lot = latest.get(item.variation_id);
      rows.push({
        id: item.variation_id,
        item_id: item.item_id,
        farm_id: farm.id,
        farm_name: farm.name,
        product_name: item.product_name,
        quantity,
        remaining: Math.max(remaining, 0),
        unit: item.measurement_unit_id ? unitById.get(item.measurement_unit_id) ?? '' : '',
        price: item.price,
        status: remaining > 0 ? 'available' : 'sold',
        harvest_date: lot?.harvest.toISOString().slice(0, 10) ?? null,
        listed_at: lot?.listed?.toISOString() ?? null,
        image_url: photos.get(item.variation_id) ?? null,
      });
    }
  }
  return rows;
}

/** Produce photos the farm set on the website, keyed by Square variation id. */
async function listingPhotos(db: FirebaseFirestore.Firestore, farmId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const snap = await db.collection('listing_photos').where('farm_id', '==', farmId).get();
  for (const d of snap.docs) if (d.data().image_url) out.set(d.id, d.data().image_url as string);
  return out;
}
