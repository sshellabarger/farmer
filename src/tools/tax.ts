import type { ToolContext } from './index.js';
import { buyerTaxSchema, taxStatusForBuyer } from '../services/tax-exempt.js';
import { certificateUploadLink, saveBuyerTaxDetails } from '../services/buyer-tax.js';

/**
 * A buyer sends its sales tax exemption details by text. The permit number is
 * not taken by text (it would sit in the message log); staff read it from the
 * uploaded certificate, or the buyer types it in Settings.
 */
async function ownMarketId(ctx: ToolContext): Promise<string | null> {
  if (!ctx.userId) return null;
  const snap = await ctx.db.collection('markets').where('user_id', '==', ctx.userId).limit(1).get();
  return snap.empty ? null : snap.docs[0].id;
}

export async function taxExemptSubmit(input: Record<string, unknown>, ctx: ToolContext) {
  const marketId = await ownMarketId(ctx);
  if (!marketId) return { error: 'not_a_buyer', message: 'Only buyer accounts send tax exemption details.' };

  const parsed = buyerTaxSchema.omit({ permit_number: true }).safeParse({
    status: input.status,
    certificate_type: input.certificate_type ?? null,
    signed_date: input.signed_date ?? null,
    legal_name: input.legal_name ?? null,
    legal_address: input.legal_address ?? null,
  });
  if (!parsed.success) return { error: 'invalid', message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };

  // Keep a permit number they already typed on the web; a text never clears it.
  const prev = (await ctx.db.collection('markets').doc(marketId).get()).data()?.tax_exempt;
  const status = await saveBuyerTaxDetails(ctx.db, ctx.env, marketId, { ...parsed.data, permit_number: prev?.permit_number ?? null }, 'text');
  const upload_url = status.certificate_uploaded ? null : await certificateUploadLink(ctx.db, ctx.env, marketId);
  return {
    success: true,
    ...status,
    upload_url,
    message: upload_url
      ? `Saved. Please upload a photo or PDF of your signed certificate here: ${upload_url}. SJCA staff will check it before your first order.`
      : 'Saved. SJCA staff will check your certificate before your next order.',
  };
}

export async function taxExemptStatus(_input: Record<string, unknown>, ctx: ToolContext) {
  const marketId = await ownMarketId(ctx);
  if (!marketId) return { error: 'not_a_buyer', message: 'Only buyer accounts have tax exemption details.' };
  const t = (await ctx.db.collection('markets').doc(marketId).get()).data()?.tax_exempt;
  const status = taxStatusForBuyer(t);
  const upload_url = status.on_file && !status.certificate_uploaded ? await certificateUploadLink(ctx.db, ctx.env, marketId) : null;
  return { ...status, certificate_type: t?.certificate_type ?? null, upload_url };
}
