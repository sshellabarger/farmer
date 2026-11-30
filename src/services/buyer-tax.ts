import type { Firestore } from 'firebase-admin/firestore';
import { randomBytes } from 'node:crypto';
import type { Env } from '../config/env.js';
import {
  buyerTaxSchema,
  notifyStaffTaxSubmitted,
  submittedTaxProfile,
  taxStatusForBuyer,
  type TaxExemptProfile,
} from './tax-exempt.js';
import { saveTaxCertificate } from './storage.js';

/**
 * A buyer's own sales tax exemption details, sent at sign-up, from Settings or
 * by text. Each change waits for SJCA staff to check it, and staff get an email.
 */

export const MAX_CERTIFICATE_BYTES = 10 * 1024 * 1024;

export async function saveBuyerTaxDetails(
  db: Firestore,
  env: Env,
  marketId: string,
  raw: unknown,
  source: 'web' | 'text',
) {
  const input = buyerTaxSchema.parse(raw);
  const ref = db.collection('markets').doc(marketId);
  const doc = await ref.get();
  if (!doc.exists) throw new Error('Market not found');
  const profile = submittedTaxProfile(input, doc.data()?.tax_exempt as TaxExemptProfile | undefined);
  await ref.update({ tax_exempt: profile, updated_at: new Date() });
  await notifyStaffTaxSubmitted(env, { marketName: doc.data()?.name ?? 'A buyer', marketId, source, what: 'details' });
  return taxStatusForBuyer(profile);
}

/** Store an uploaded certificate privately on the buyer. A new file needs a new check. */
export async function attachBuyerCertificate(
  db: Firestore,
  env: Env,
  marketId: string,
  buffer: Buffer,
  mime: string,
  source: 'web' | 'text',
) {
  if (buffer.length > MAX_CERTIFICATE_BYTES) throw new Error('File is larger than 10 MB');
  const ref = db.collection('markets').doc(marketId);
  const doc = await ref.get();
  if (!doc.exists) throw new Error('Market not found');
  const path = await saveTaxCertificate(env, marketId, buffer, mime);
  await ref.update({
    'tax_exempt.certificate_file': path,
    'tax_exempt.verified_by': null,
    'tax_exempt.verified_at': null,
    'tax_exempt.submitted_at': new Date(),
    updated_at: new Date(),
  });
  await notifyStaffTaxSubmitted(env, { marketName: doc.data()?.name ?? 'A buyer', marketId, source, what: 'certificate' });
  const after = (await ref.get()).data()?.tax_exempt as TaxExemptProfile | undefined;
  return taxStatusForBuyer(after);
}

/** A 7-day link a buyer can open on a phone to upload its certificate. */
export async function certificateUploadLink(db: Firestore, env: Env, marketId: string): Promise<string> {
  const token = randomBytes(9).toString('base64url');
  await db.collection('upload_links').doc(token).set({
    kind: 'tax_certificate',
    market_id: marketId,
    expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000),
    created_at: new Date(),
  });
  return `${env.APP_URL}/upload-certificate?token=${token}`;
}
