import type { ToolContext } from './index.js';
import { validateHarvestDate } from '../utils/freshness.js';
import { v4 as uuid } from 'uuid';
import { squareEnabled } from '../services/square.js';
import { squareInventoryAdd, squareInventoryQuery } from './inventory-square.js';

export async function inventoryAdd(input: Record<string, unknown>, ctx: ToolContext) {
  // Square is the system of record once a token is configured.
  if (squareEnabled(ctx.env)) return squareInventoryAdd(input, ctx);
  const { db, userId } = ctx;
  if (!userId) throw new Error('User not registered');

  const farmSnap = await db.collection('farms').where('user_id', '==', userId).limit(1).get();
  if (farmSnap.empty) throw new Error('No farm found for this user');
  const farmId = farmSnap.docs[0].id;
  const farm = farmSnap.docs[0].data();

  const productName = input.product as string;
  const quantity = input.quantity as number;
  const unit = input.unit as string;
  const price = input.price as number | undefined;
  const category = (input.category as string) || 'General';
  const harvestDate = input.harvest_date as string | undefined;

  // Validate the harvest date up front so a wrong-year/typo date never reaches
  // storage (defaults to today when the farmer didn't specify one).
  let harvestDateValue: Date;
  if (harvestDate) {
    const r = validateHarvestDate(harvestDate);
    if (!r.ok) return { error: 'invalid_harvest_date', message: r.message };
    harvestDateValue = r.date;
  } else {
    harvestDateValue = new Date();
  }

  // Find or create product
  const prodSnap = await db.collection('products')
    .where('farm_id', '==', farmId)
    .get();

  let productId: string | undefined;
  let defaultPrice: number | null = null;
  let productImageUrl: string | null = null;

  for (const doc of prodSnap.docs) {
    if (doc.data().name.toLowerCase() === productName.toLowerCase()) {
      productId = doc.id;
      defaultPrice = doc.data().default_price;
      productImageUrl = doc.data().image_url ?? null;
      break;
    }
  }

  if (!productId) {
    productId = uuid();
    await db.collection('products').doc(productId).set({
      farm_id: farmId,
      name: productName,
      category,
      unit,
      default_price: price ?? null,
      seasonal: false,
      created_at: new Date(),
    });
  }

  const finalPrice = price ?? (defaultPrice ? Number(defaultPrice) : undefined);
  if (!finalPrice) {
    return { needs_price: true, product_name: productName, message: 'What price per ' + unit + '?' };
  }

  const invId = uuid();
  await db.collection('inventory').doc(invId).set({
    farm_id: farmId,
    product_id: productId,
    quantity,
    remaining: quantity,
    price: finalPrice,
    // Validated above; defaults to today when the farmer didn't specify one.
    harvest_date: harvestDateValue,
    status: 'available',
    listed_at: new Date(),
  });

  return {
    success: true,
    inventory_id: invId,
    product_name: productName,
    quantity,
    unit,
    price: finalPrice,
    harvest_date: harvestDateValue.toISOString().slice(0, 10),
    farm_name: farm.name,
    // Photo flow: tell the assistant whether a saved photo exists for this product,
    // so it can offer the right options (see produce_photo tool).
    product_image_on_file: !!productImageUrl,
  };
}

export async function producePhoto(input: Record<string, unknown>, ctx: ToolContext) {
  if (squareEnabled(ctx.env)) {
    const { squareProducePhoto } = await import('./sms-square.js');
    try {
      return await squareProducePhoto(input, ctx);
    } catch (err) {
      console.error('[produce_photo] Square path failed:', err instanceof Error ? (err.stack || err.message) : err);
      return { error: 'photo_failed', message: 'Could not complete the photo action.' };
    }
  }
  const { db, env } = ctx;
  const inventoryId = input.inventory_id as string;
  // Photos are added through the web upload page only.
  const mode = 'upload' as const;
  if (!inventoryId) return { error: 'inventory_id is required' };

  const { setProducePhoto } = await import('../services/produce-photo.js');
  try {
    return await setProducePhoto(db, env, inventoryId, mode);
  } catch (err) {
    console.error(`[produce_photo] mode=${mode} inv=${inventoryId} failed:`, err instanceof Error ? (err.stack || err.message) : err);
    return { error: 'photo_failed', message: 'Could not complete the photo action.' };
  }
}

export async function inventoryUpdate(input: Record<string, unknown>, ctx: ToolContext) {
  if (squareEnabled(ctx.env)) {
    const { squareInventoryUpdate } = await import('./sms-square.js');
    return squareInventoryUpdate(input, ctx);
  }
  const { db } = ctx;
  const inventoryId = input.inventory_id as string;

  const updates: Record<string, unknown> = {};
  if (input.remaining !== undefined) updates.remaining = input.remaining;
  if (input.price !== undefined) updates.price = input.price;
  if (input.status !== undefined) updates.status = input.status;
  if (input.harvest_date !== undefined) {
    if (input.harvest_date) {
      const r = validateHarvestDate(input.harvest_date as string);
      if (!r.ok) return { error: 'invalid_harvest_date', message: r.message };
      updates.harvest_date = r.date;
    } else {
      updates.harvest_date = null;
    }
  }

  if (Object.keys(updates).length === 0) {
    return { error: 'No fields to update' };
  }

  const ref = db.collection('inventory').doc(inventoryId);
  const doc = await ref.get();
  if (!doc.exists) throw new Error('Inventory not found');
  const current = doc.data()!;

  // Keep status consistent with remaining/quantity unless explicitly set.
  if (input.status === undefined && input.remaining !== undefined) {
    const newRemaining = Number(input.remaining);
    const qty = Number(current.quantity ?? newRemaining);
    updates.status = newRemaining <= 0 ? 'sold' : newRemaining < qty ? 'partial' : 'available';
  }

  await ref.update(updates);
  const updated = await ref.get();
  return { success: true, inventory: { id: updated.id, ...updated.data() } };
}

export async function inventoryClearAll(input: Record<string, unknown>, ctx: ToolContext) {
  if (squareEnabled(ctx.env)) {
    const { squareInventoryClearAll } = await import('./sms-square.js');
    return squareInventoryClearAll(input, ctx);
  }
  const { db, userId } = ctx;
  if (!userId) throw new Error('User not registered');

  const farmSnap = await db.collection('farms').where('user_id', '==', userId).limit(1).get();
  if (farmSnap.empty) throw new Error('No farm found for this user');
  const farmId = farmSnap.docs[0].id;

  const invSnap = await db.collection('inventory')
    .where('farm_id', '==', farmId)
    .get();
  const activeDocs = invSnap.docs.filter((d) => ['available', 'partial'].includes(d.data().status));

  if (activeDocs.length === 0) {
    return { success: true, cleared: 0, message: 'No active inventory to clear.' };
  }

  const batch = db.batch();
  for (const doc of activeDocs) {
    batch.update(doc.ref, { remaining: 0, status: 'sold' });
  }
  await batch.commit();

  return { success: true, cleared: activeDocs.length, message: `Cleared ${activeDocs.length} inventory item(s).` };
}

export async function inventoryQuery(input: Record<string, unknown>, ctx: ToolContext) {
  if (squareEnabled(ctx.env)) return squareInventoryQuery(input, ctx);
  const { db, userId } = ctx;

  let farmId: string | undefined = input.farm_id as string | undefined;

  if (!farmId && userId) {
    const farmSnap = await db.collection('farms').where('user_id', '==', userId).limit(1).get();
    if (!farmSnap.empty) farmId = farmSnap.docs[0].id;
  }

  // Filter by farm at DB layer when possible; filter status in memory.
  let query: FirebaseFirestore.Query = db.collection('inventory');
  if (farmId) query = query.where('farm_id', '==', farmId);

  const rawSnapshot = await query.get();
  const snapshot = { docs: rawSnapshot.docs.filter((d) => ['available', 'partial'].includes(d.data().status)) };

  const results = await Promise.all(
    snapshot.docs.map(async (doc) => {
      const inv = doc.data();
      const prodDoc = await db.collection('products').doc(inv.product_id).get();
      const product = prodDoc.data() || {};
      const farmDoc = await db.collection('farms').doc(inv.farm_id).get();

      if (input.category && !product.category?.toLowerCase().includes((input.category as string).toLowerCase())) return null;
      if (input.search && !product.name?.toLowerCase().includes((input.search as string).toLowerCase())) return null;

      return {
        id: doc.id,
        product_name: product.name || 'Unknown',
        category: product.category || '',
        farm_name: farmDoc.data()?.name || 'Unknown',
        remaining: inv.remaining,
        unit: product.unit || '',
        price: inv.price,
        status: inv.status,
        harvest_date: inv.harvest_date,
      };
    }),
  );

  const filtered = results.filter(Boolean);
  return { count: filtered.length, inventory: filtered };
}
