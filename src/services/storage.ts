import { getStorage } from 'firebase-admin/storage';
import { randomUUID } from 'node:crypto';
import type { Env } from '../config/env.js';

/**
 * Upload an image buffer to Firebase Storage and return a stable, tokenized
 * download URL (works with uniform bucket-level access — no public ACL needed).
 */
export async function uploadImageBuffer(
  env: Env,
  buffer: Buffer,
  mime: string,
): Promise<{ url: string; filename: string }> {
  const ext = mime.split('/')[1]?.replace('jpeg', 'jpg') || 'jpg';
  const filename = `uploads/${randomUUID()}.${ext}`;

  const bucket = getStorage().bucket(env.STORAGE_BUCKET);
  const file = bucket.file(filename);

  const downloadToken = randomUUID();
  await file.save(buffer, {
    contentType: mime,
    // Force a simple (non-resumable) upload. Resumable uploads 404 ("bucket does
    // not exist") against .firebasestorage.app buckets; images are small enough
    // that a single-request upload is the right choice anyway.
    resumable: false,
    metadata: { metadata: { firebaseStorageDownloadTokens: downloadToken } },
  });

  const url = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(filename)}?alt=media&token=${downloadToken}`;
  return { url, filename };
}

/** File types a buyer may send as a tax exemption certificate. */
export const CERTIFICATE_TYPES: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/webp': 'webp',
};

/**
 * Save a buyer's tax exemption certificate privately: no download token, and
 * storage rules deny client reads, so only the server (and staff through the
 * admin route) can open it. Returns the storage path to keep on the buyer.
 */
export async function saveTaxCertificate(env: Env, marketId: string, buffer: Buffer, mime: string): Promise<string> {
  const ext = CERTIFICATE_TYPES[mime];
  if (!ext) throw new Error('Unsupported certificate file type');
  const path = `tax-certificates/${marketId}/${new Date().toISOString().slice(0, 10)}-${randomUUID()}.${ext}`;
  await getStorage().bucket(env.STORAGE_BUCKET).file(path).save(buffer, {
    contentType: mime,
    resumable: false,
  });
  return path;
}

/** Read a private certificate back, for staff. */
export async function readTaxCertificate(env: Env, path: string): Promise<{ buffer: Buffer; contentType: string }> {
  if (!path.startsWith('tax-certificates/')) throw new Error('Not a certificate path');
  const file = getStorage().bucket(env.STORAGE_BUCKET).file(path);
  const [[buffer], [meta]] = await Promise.all([file.download(), file.getMetadata()]);
  return { buffer, contentType: (meta.contentType as string) || 'application/octet-stream' };
}
