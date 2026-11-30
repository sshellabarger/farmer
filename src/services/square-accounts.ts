import type { Firestore } from 'firebase-admin/firestore';
import type { Env } from '../config/env.js';
import { idempotencyKey, squareEnabled, squareRequest } from './square.js';

/**
 * Square setup for new accounts.
 *
 * A farm sells through FarmLink as a Square Vendor; a wholesale buyer is
 * invoiced as a Square Customer. These helpers link a FarmLink farm or buyer
 * to its Square record, creating one when none exists, and save the id on the
 * FarmLink record. They run at signup and again the first time the farm lists
 * stock or the buyer orders, so a signup that hit a Square error heals itself.
 *
 * Both are safe to call repeatedly: an already-linked record returns its id
 * with no Square call, and creates use a stable idempotency key per record.
 */

type SquareEnv = Pick<Env, 'SQUARE_ACCESS_TOKEN' | 'SQUARE_ENVIRONMENT' | 'SQUARE_LOCATION_ID' | 'SQUARE_CATEGORY_ID' | 'NODE_ENV'>;
type Doc = FirebaseFirestore.DocumentData;

interface SquareVendor { id: string; name?: string; status?: string }
interface SquareCustomer { id: string }

/** US phone to E.164 (+1XXXXXXXXXX), or undefined when it isn't one. */
export function toE164(phone: unknown): string | undefined {
  if (typeof phone !== 'string') return undefined;
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return undefined;
}

async function loadDoc(db: Firestore, col: 'farms' | 'markets', id: string, data?: Doc): Promise<Doc | null> {
  if (data) return data;
  const snap = await db.collection(col).doc(id).get();
  return snap.exists ? (snap.data() ?? null) : null;
}

/**
 * Returns the farm's Square vendor id, linking or creating the vendor when the
 * farm has none. Returns null when Square isn't configured or the farm is gone.
 *
 * An existing ACTIVE vendor with exactly the farm's name is reused (many farms
 * are already vendors from store consignment), unless another FarmLink farm is
 * already linked to it.
 */
export async function ensureFarmVendor(db: Firestore, env: SquareEnv, farmId: string, farmData?: Doc): Promise<string | null> {
  const farm = await loadDoc(db, 'farms', farmId, farmData);
  if (!farm) return null;
  if (farm.square_vendor_id) return farm.square_vendor_id as string;
  if (!squareEnabled(env)) return null;

  const name = String(farm.name ?? '').trim();
  if (!name) return null;

  let vendorId: string | undefined;

  const found = await squareRequest<{ vendors?: SquareVendor[] }>(env, 'POST', '/v2/vendors/search', {
    filter: { name: [name], status: ['ACTIVE'] },
  });
  const matches = (found.vendors ?? []).filter((v) => v.name?.trim().toLowerCase() === name.toLowerCase());
  if (matches.length === 1) {
    const taken = await db.collection('farms').where('square_vendor_id', '==', matches[0].id).limit(1).get();
    const takenByOther = taken.docs.some((d) => d.id !== farmId);
    if (takenByOther) {
      throw new Error(`Square vendor "${name}" is already linked to another FarmLink farm. Rename one of the farms, then try again.`);
    }
    vendorId = matches[0].id;
  } else if (matches.length > 1) {
    throw new Error(`Square has ${matches.length} active vendors named "${name}". An admin needs to pick one.`);
  }

  if (!vendorId) {
    const phone = toE164(farm.phone);
    const email = typeof farm.email === 'string' && farm.email ? farm.email : undefined;
    const created = await squareRequest<{ vendor: SquareVendor }>(env, 'POST', '/v2/vendors/create', {
      idempotency_key: idempotencyKey('farm-vendor', farmId),
      vendor: {
        name,
        status: 'ACTIVE',
        ...(phone || email
          ? { contacts: [{ name, ordinal: 0, ...(email ? { email_address: email } : {}), ...(phone ? { phone_number: phone } : {}) }] }
          : {}),
        note: 'Created by FarmLink',
      },
    });
    vendorId = created.vendor.id;
  }

  await db.collection('farms').doc(farmId).update({ square_vendor_id: vendorId, updated_at: new Date() });
  return vendorId;
}

/**
 * Returns the buyer's Square customer id, linking or creating the customer
 * when the buyer has none. Returns null when Square isn't configured or the
 * buyer is gone.
 *
 * An existing customer is reused only when exactly one matches the buyer's
 * phone, or failing that exactly one matches its email.
 */
export async function ensureBuyerCustomer(db: Firestore, env: SquareEnv, marketId: string, marketData?: Doc): Promise<string | null> {
  const market = await loadDoc(db, 'markets', marketId, marketData);
  if (!market) return null;
  if (market.square_customer_id) return market.square_customer_id as string;
  if (!squareEnabled(env)) return null;

  const name = String(market.name ?? '').trim();
  const phone = toE164(market.phone);
  const email = typeof market.email === 'string' && market.email ? market.email.trim() : undefined;

  const searchOne = async (filter: Record<string, unknown>): Promise<string | undefined> => {
    const res = await squareRequest<{ customers?: SquareCustomer[] }>(env, 'POST', '/v2/customers/search', {
      query: { filter },
      limit: 2,
    });
    return res.customers?.length === 1 ? res.customers[0].id : undefined;
  };

  let customerId: string | undefined;
  if (phone) customerId = await searchOne({ phone_number: { exact: phone } });
  if (!customerId && email) customerId = await searchOne({ email_address: { exact: email } });

  if (!customerId) {
    if (!name && !phone && !email) return null;
    const created = await squareRequest<{ customer: SquareCustomer }>(env, 'POST', '/v2/customers', {
      idempotency_key: idempotencyKey('buyer-customer', marketId),
      ...(name ? { company_name: name } : {}),
      ...(phone ? { phone_number: phone } : {}),
      ...(email ? { email_address: email } : {}),
      reference_id: `farmlink-buyer-${marketId}`,
      note: 'FarmLink wholesale buyer',
    });
    customerId = created.customer.id;
  }

  await db.collection('markets').doc(marketId).update({ square_customer_id: customerId, updated_at: new Date() });
  return customerId;
}
