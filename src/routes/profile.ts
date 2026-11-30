import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { verifyJwt } from '../utils/jwt.js';
import { MARKET_TYPES } from '../types/schema.js';
import { taxStatusForBuyer } from '../services/tax-exempt.js';
import { attachBuyerCertificate, saveBuyerTaxDetails } from '../services/buyer-tax.js';
import { CERTIFICATE_TYPES } from '../services/storage.js';

const addressSchema = z.object({
  street: z.string(),
  city: z.string(),
  state: z.string(),
  zip: z.string(),
  country: z.string().optional(),
}).nullable().optional();

const contactSchema = z.object({
  name: z.string(),
  role: z.string(),
  phone: z.string().optional(),
  email: z.string().email().optional(),
});

function getUserId(request: any, env: any): string | null {
  const authHeader = request.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) return null;
  const payload = verifyJwt(authHeader.slice(7), env.JWT_SECRET);
  return payload?.sub ?? null;
}

export async function profileRoutes(app: FastifyInstance) {
  // GET /api/profile
  app.get('/', async (request, reply) => {
    const userId = getUserId(request, app.env);
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' });

    const userDoc = await app.db.collection('users').doc(userId).get();
    if (!userDoc.exists) return reply.status(404).send({ error: 'User not found' });

    const farmSnap = await app.db.collection('farms').where('user_id', '==', userId).limit(1).get();
    const marketSnap = await app.db.collection('markets').where('user_id', '==', userId).limit(1).get();

    const user = { id: userDoc.id, ...userDoc.data() };
    const farm = farmSnap.empty ? null : { id: farmSnap.docs[0].id, ...farmSnap.docs[0].data() };
    const marketData = marketSnap.empty ? null : marketSnap.docs[0].data();
    const market = marketData
      ? {
          id: marketSnap.docs[0].id,
          ...marketData,
          // The buyer sees its own details; the stored file path stays on the server.
          tax_exempt: marketData.tax_exempt ? { ...marketData.tax_exempt, certificate_file: undefined } : null,
          tax_status: taxStatusForBuyer(marketData.tax_exempt),
        }
      : null;

    return { user, farm, market };
  });

  // PUT /api/profile/user
  app.put('/user', async (request, reply) => {
    const userId = getUserId(request, app.env);
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' });

    const schema = z.object({
      name: z.string().min(1).optional(),
      email: z.string().email().nullable().optional(),
      logo_url: z.string().nullable().optional(),
    });

    const data = schema.parse(request.body);
    const updates: Record<string, unknown> = { updated_at: new Date() };
    if (data.name !== undefined) updates.name = data.name;
    if (data.email !== undefined) updates.email = data.email;
    if (data.logo_url !== undefined) updates.logo_url = data.logo_url;

    if (Object.keys(updates).length <= 1) return reply.badRequest('No fields to update');

    await app.db.collection('users').doc(userId).update(updates);
    const updated = await app.db.collection('users').doc(userId).get();
    return { id: updated.id, ...updated.data() };
  });

  // PUT /api/profile/farm
  app.put('/farm', async (request, reply) => {
    const userId = getUserId(request, app.env);
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' });

    const schema = z.object({
      name: z.string().min(1).optional(),
      location: z.string().optional(),
      specialty: z.string().nullable().optional(),
      phone: z.string().nullable().optional(),
      email: z.string().email().nullable().optional(),
      logo_url: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      physical_address: addressSchema,
      billing_address: addressSchema,
      contacts: z.array(contactSchema).optional(),
      delivery_schedule: z.array(z.object({
        day: z.string(),
        time_window: z.string(),
        areas: z.array(z.string()).optional(),
      })).optional(),
    });

    const data = schema.parse(request.body);
    const updates: Record<string, unknown> = { updated_at: new Date() };
    for (const [key, value] of Object.entries(data)) {
      if (value !== undefined) updates[key] = value;
    }

    if (Object.keys(updates).length <= 1) return reply.badRequest('No fields to update');

    const farmSnap = await app.db.collection('farms').where('user_id', '==', userId).limit(1).get();
    if (farmSnap.empty) return reply.notFound('Farm not found');

    const farmRef = farmSnap.docs[0].ref;
    await farmRef.update(updates);
    const updated = await farmRef.get();
    return { id: updated.id, ...updated.data() };
  });

  // PUT /api/profile/market
  app.put('/market', async (request, reply) => {
    const userId = getUserId(request, app.env);
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' });

    const schema = z.object({
      name: z.string().min(1).optional(),
      location: z.string().optional(),
      // Accept legacy 'co-op' from older clients/docs, normalize to 'co_op'.
      type: z.enum([...MARKET_TYPES, 'co-op'] as const)
        .transform((t) => (t === 'co-op' ? 'co_op' : t))
        .optional(),
      delivery_pref: z.enum(['pickup', 'delivery', 'either']).optional(),
      phone: z.string().nullable().optional(),
      email: z.string().email().nullable().optional(),
      logo_url: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      physical_address: addressSchema,
      billing_address: addressSchema,
      contacts: z.array(contactSchema).optional(),
    });

    const data = schema.parse(request.body);
    const updates: Record<string, unknown> = { updated_at: new Date() };
    for (const [key, value] of Object.entries(data)) {
      if (value !== undefined) updates[key] = value;
    }

    if (Object.keys(updates).length <= 1) return reply.badRequest('No fields to update');

    const marketSnap = await app.db.collection('markets').where('user_id', '==', userId).limit(1).get();
    if (marketSnap.empty) return reply.notFound('Market not found');

    const marketRef = marketSnap.docs[0].ref;
    await marketRef.update(updates);
    const updated = await marketRef.get();
    return { id: updated.id, ...updated.data() };
  });

  // PUT /api/profile/market/tax-exempt: the buyer's sales tax exemption details. Staff verify them.
  app.put('/market/tax-exempt', async (request, reply) => {
    const userId = getUserId(request, app.env);
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' });
    const marketSnap = await app.db.collection('markets').where('user_id', '==', userId).limit(1).get();
    if (marketSnap.empty) return reply.notFound('Market not found');
    const tax_status = await saveBuyerTaxDetails(app.db, app.env, marketSnap.docs[0].id, request.body, 'web');
    return { success: true, tax_status };
  });

  // POST /api/profile/market/tax-certificate: upload the signed certificate (PDF or photo). Stored privately.
  app.post('/market/tax-certificate', async (request, reply) => {
    const userId = getUserId(request, app.env);
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' });
    const marketSnap = await app.db.collection('markets').where('user_id', '==', userId).limit(1).get();
    if (marketSnap.empty) return reply.notFound('Market not found');

    const file = await request.file();
    if (!file) return reply.badRequest('No file uploaded');
    if (!CERTIFICATE_TYPES[file.mimetype]) return reply.badRequest('Please upload a PDF or a photo (JPG, PNG or HEIC).');
    const chunks: Buffer[] = [];
    for await (const chunk of file.file) chunks.push(chunk as Buffer);
    const tax_status = await attachBuyerCertificate(app.db, app.env, marketSnap.docs[0].id, Buffer.concat(chunks), file.mimetype, 'web');
    return { success: true, tax_status };
  });
}
