import { v4 as uuid } from 'uuid';
import type { ToolContext } from './index.js';
import type { AuthUser } from '../middleware/rbac.js';
import { linked, squareStockRows, type LinkedFarm } from './inventory-square.js';
import { squareOrderQuery } from './orders-square.js';
import { marketAvailable, updateListing, WebError } from '../services/square-web.js';
import { squareRequest, type SquareVariation } from '../services/square.js';
import { uploadImageBuffer } from '../services/storage.js';
import { generateProduceImage } from '../services/imagen.js';
import { listDays, loadSchedule } from '../services/schedule.js';
import { centralDay } from '../utils/central-time.js';
import { DEPOT } from '../config/depot.js';
import { sendToConnectedMarkets } from './notifications.js';

/**
 * The text tools that still read the old app records, moved onto Square:
 * changing or clearing stock, produce photos, new-stock alerts to buyers,
 * what is coming up, and what a buyer can order. A listing's id is its Square
 * variation id; the id inventory_add returns (a harvest lot) works too.
 */

/** The texting user, in the shape the web helpers check ownership with. */
export async function smsUser(ctx: ToolContext): Promise<AuthUser | null> {
  if (!ctx.userId) return null;
  const user = (await ctx.db.collection('users').doc(ctx.userId).get()).data();
  if (!user) return null;
  const [farm, market] = await Promise.all([
    ctx.db.collection('farms').where('user_id', '==', ctx.userId).limit(1).get(),
    ctx.db.collection('markets').where('user_id', '==', ctx.userId).limit(1).get(),
  ]);
  return {
    id: ctx.userId,
    role: user.role,
    phone: user.phone ?? ctx.phone ?? null,
    farmId: farm.empty ? null : farm.docs[0].id,
    marketId: market.empty ? null : market.docs[0].id,
  };
}

async function ownFarm(ctx: ToolContext, user: AuthUser): Promise<LinkedFarm | null> {
  if (!user.farmId) return null;
  const doc = await ctx.db.collection('farms').doc(user.farmId).get();
  return doc.exists ? linked(doc.id, doc.data()!) : null;
}

/** A harvest lot id or a Square variation id, as the variation id plus what the lot knows. */
async function listingRef(ctx: ToolContext, id: string): Promise<{ variationId: string; farmId: string | null; productName: string | null }> {
  const lot = await ctx.db.collection('harvest_lots').doc(id).get();
  if (lot.exists) {
    const d = lot.data()!;
    return { variationId: d.square_variation_id, farmId: d.farm_id ?? null, productName: d.product_name ?? null };
  }
  return { variationId: id, farmId: null, productName: null };
}

async function variationName(ctx: ToolContext, variationId: string): Promise<string | null> {
  try {
    const v = (await squareRequest<{ object: SquareVariation }>(ctx.env, 'GET', `/v2/catalog/object/${encodeURIComponent(variationId)}`)).object;
    return v.item_variation_data.name ?? null;
  } catch {
    return null;
  }
}

const failed = (err: unknown) => {
  if (err instanceof WebError) return { error: err.statusCode === 403 ? 'not_your_listing' : 'update_failed', message: err.message };
  throw err;
};

export async function squareInventoryUpdate(input: Record<string, unknown>, ctx: ToolContext) {
  const user = await smsUser(ctx);
  if (!user) return { error: 'not_registered', message: 'Sign up first to change stock.' };
  if (!input.inventory_id) return { error: 'missing_inventory_id', message: 'Which listing? Check inventory_query for its id.' };
  const { variationId } = await listingRef(ctx, String(input.inventory_id));

  const body: Record<string, unknown> = {};
  for (const k of ['remaining', 'price', 'harvest_date', 'status'] as const) if (input[k] !== undefined) body[k] = input[k];
  if (Object.keys(body).length === 0) return { error: 'No fields to update' };

  try {
    await updateListing(ctx.db, ctx.env, user, variationId, body);
  } catch (err) {
    return failed(err);
  }
  return { success: true, inventory_id: variationId, updated: Object.keys(body) };
}

export async function squareInventoryClearAll(_input: Record<string, unknown>, ctx: ToolContext) {
  const user = await smsUser(ctx);
  if (!user) return { error: 'not_registered', message: 'Sign up first to change stock.' };
  const farm = await ownFarm(ctx, user);
  if (!farm) return { error: 'no_farm', message: 'No farm is set up for this phone yet.' };

  const rows = (await squareStockRows(ctx.db, ctx.env, [farm])).filter((r) => r.remaining > 0);
  if (rows.length === 0) return { success: true, cleared: 0, message: 'No active inventory to clear.' };
  for (const r of rows) await updateListing(ctx.db, ctx.env, user, r.id, { remaining: 0 });
  return { success: true, cleared: rows.length, message: `Cleared ${rows.length} listing${rows.length === 1 ? '' : 's'}. Items already on open orders stay with those orders.` };
}

export async function squareProducePhoto(input: Record<string, unknown>, ctx: ToolContext) {
  const user = await smsUser(ctx);
  if (!user) return { error: 'not_registered', message: 'Sign up first to add photos.' };
  const mode = input.mode as 'existing' | 'generate' | 'upload';
  if (!input.inventory_id || !mode) return { error: 'inventory_id and mode are required' };
  const ref = await listingRef(ctx, String(input.inventory_id));
  const productName = ref.productName ?? (await variationName(ctx, ref.variationId)) ?? 'produce';

  if (mode === 'existing') {
    const photo = (await ctx.db.collection('listing_photos').doc(ref.variationId).get()).data()?.image_url;
    if (!photo) return { success: false, error: 'no_existing', message: `No photo on file yet for ${productName}.` };
    return { success: true, url: photo, message: `Kept your saved photo for ${productName}. ✅` };
  }

  if (mode === 'generate') {
    const { buffer, mime } = await generateProduceImage(ctx.env, productName);
    const { url } = await uploadImageBuffer(ctx.env, buffer, mime);
    try {
      await updateListing(ctx.db, ctx.env, user, ref.variationId, { image_url: url });
    } catch (err) {
      return failed(err);
    }
    return { success: true, url, message: `Generated a photo for ${productName}. ✅` };
  }

  // Upload: a 24-hour link that attaches the photo to this listing.
  const farmId = ref.farmId ?? user.farmId;
  if (!farmId || (user.role !== 'admin' && farmId !== user.farmId)) {
    return { error: 'not_your_listing', message: 'You can only add photos to your own listings.' };
  }
  const token = uuid().replace(/-/g, '').slice(0, 12);
  await ctx.db.collection('upload_links').doc(token).set({
    variation_id: ref.variationId,
    farm_id: farmId,
    product_name: productName,
    expires_at: new Date(Date.now() + 24 * 3600 * 1000),
    created_at: new Date(),
  });
  const url = `${ctx.env.APP_URL}/upload-photo?token=${token}`;
  return { success: true, url, message: `Here's a link to add a photo for ${productName}: ${url}` };
}

/** Text the farm's connected buyers about a listing, best buyers first, using each one's delay. */
export async function squareNotifyMarkets(input: Record<string, unknown>, ctx: ToolContext) {
  const user = await smsUser(ctx);
  if (!user) return { error: 'not_registered', message: 'Sign up first to send alerts.' };
  if (!input.inventory_id) return { error: 'missing_inventory_id' };
  const ref = await listingRef(ctx, String(input.inventory_id));

  const farmId = ref.farmId ?? user.farmId;
  if (!farmId || (user.role !== 'admin' && farmId !== user.farmId)) {
    return { error: 'not_your_listing', message: 'You can only send alerts about your own listings.' };
  }
  const farmDoc = await ctx.db.collection('farms').doc(farmId).get();
  const farm = farmDoc.exists ? linked(farmDoc.id, farmDoc.data()!) : null;
  if (!farm) return { error: 'farm_not_linked', message: 'This farm is not set up in Square yet.' };

  const row = (await squareStockRows(ctx.db, ctx.env, [farm])).find((r) => r.id === ref.variationId);
  if (!row || row.remaining <= 0 || row.price === null) {
    return { error: 'not_available', message: 'That listing has no stock left to offer.' };
  }

  const message = `New from ${farm.name}: ${row.remaining} ${row.unit} of ${row.product_name} @ $${row.price.toFixed(2)}/${row.unit}. Reply to order!`;
  return sendToConnectedMarkets(ctx.db, ctx.env, farm.id, ref.variationId, message, input.market_ids as string[] | undefined);
}

/** What is coming up for the texting farm or buyer, on the set days. */
export async function squareDeliveryQuery(input: Record<string, unknown>, ctx: ToolContext) {
  const res = (await squareOrderQuery({ limit: 50, ...(input.market_id ? { market_id: input.market_id } : {}) }, ctx)) as {
    orders: Array<ReturnType<typeof import('./orders-square.js').summary> & { farm_name: string; market_name: string }>;
  };
  const date = input.date ? String(input.date) : null;

  const deliveries = res.orders
    .filter((o) => ['pending', 'confirmed', 'in_transit'].includes(o.status))
    .map((o) => {
      const buyerDay = o.scheduled_at ? centralDay(new Date(o.scheduled_at)) : null;
      const farmDay = o.farm_pickup ? o.pickup_day : o.dropoff_day;
      return {
        id: o.id,
        order_number: o.order_number,
        status: o.status,
        total: o.total,
        farm_name: o.farm_name,
        market_name: o.market_name,
        buyer_gets_it: o.fulfillment === 'delivery' ? 'delivered by Little Farm Stop' : 'picked up at Little Farm Stop',
        buyer_day: buyerDay,
        farm_brings_it: o.farm_pickup ? 'Little Farm Stop collects from the farm' : 'the farm drops it off at Little Farm Stop',
        farm_day: farmDay ?? null,
        checked_in_at_store: o.status === 'in_transit',
      };
    })
    .filter((d) => !date || d.buyer_day === date || d.farm_day === date)
    .sort((a, b) => String(a.farm_day ?? a.buyer_day ?? '9999').localeCompare(String(b.farm_day ?? b.buyer_day ?? '9999')));

  const s = await loadSchedule(ctx.db);
  return {
    count: deliveries.length,
    deliveries,
    little_farm_stop_address: DEPOT.short,
    ...(s
      ? {
          set_days: {
            farm_dropoff: listDays(s.dropoff_days) + (s.dropoff_window ? `, ${s.dropoff_window}` : ''),
            farm_pickup: listDays(s.pickup_days) + (s.pickup_window ? `, ${s.pickup_window}` : ''),
            buyers: listDays(s.buyer_days) + (s.buyer_window ? `, ${s.buyer_window}` : ''),
          },
        }
      : {}),
  };
}

/** What a buyer can order: in-stock listings of its connected farms. */
export async function squareMarketAvailable(marketId: string, ctx: ToolContext) {
  const { inventory } = await marketAvailable(ctx.db, ctx.env, marketId);
  return {
    count: inventory.length,
    available_inventory: inventory.map((r) => ({
      id: r.id, product_name: r.product_name, farm_name: r.farm_name, remaining: r.remaining,
      unit: r.unit, price: r.price, harvest_date: r.harvest_date,
    })),
  };
}
