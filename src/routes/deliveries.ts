import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, requireRole } from '../middleware/rbac.js';
import { loadSchedule, nextBuyerDays } from '../services/schedule.js';
import { squareEnabled } from '../services/square.js';
import { webDeliveries } from '../services/square-web.js';

export async function deliveryRoutes(app: FastifyInstance) {
  const auth = authenticate(app);

  // GET /api/deliveries/trips — farm pickups and buyer deliveries to make, from Square.
  app.get('/trips', { preHandler: [auth] }, async (request, reply) => {
    if (!squareEnabled(app.env)) return reply.badRequest('Square is not configured');
    return webDeliveries(app.db, app.env, request.authUser!);
  });

  // GET /api/deliveries/days — SJCA's set days, for farms and buyers to see.
  app.get('/days', { preHandler: [auth] }, async () => {
    const schedule = await loadSchedule(app.db);
    return {
      schedule: schedule && {
        dropoff_days: schedule.dropoff_days, dropoff_window: schedule.dropoff_window,
        pickup_days: schedule.pickup_days, pickup_window: schedule.pickup_window,
        buyer_days: schedule.buyer_days, buyer_window: schedule.buyer_window,
        cutoff_hours: schedule.cutoff_hours,
      },
      next_days: schedule ? nextBuyerDays(schedule, new Date(), 3) : [],
    };
  });

  // Old delivery records (before Square). Staff only.
  const adminOnly = requireRole('admin');

  // GET /api/deliveries?farm_id=&market_id=
  app.get<{ Querystring: Record<string, string> }>('/', { preHandler: [auth, adminOnly] }, async (request) => {
    const { farm_id, market_id } = request.query;

    let query: FirebaseFirestore.Query = app.db.collection('deliveries');
    query = query.orderBy('scheduled_at', 'asc');

    const snapshot = await query.get();

    const deliveries = await Promise.all(
      snapshot.docs.map(async (doc) => {
        const deliv = doc.data();
        const orderDoc = await app.db.collection('orders').doc(deliv.order_id).get();
        if (!orderDoc.exists) return null;
        const order = orderDoc.data()!;

        if (farm_id && order.farm_id !== farm_id) return null;
        if (market_id && order.market_id !== market_id) return null;

        const farmDoc = await app.db.collection('farms').doc(order.farm_id).get();
        const marketDoc = await app.db.collection('markets').doc(order.market_id).get();

        return {
          id: doc.id,
          type: deliv.type,
          scheduled_at: deliv.scheduled_at,
          completed_at: deliv.completed_at,
          status: deliv.status,
          notes: deliv.notes,
          order_id: deliv.order_id,
          order_number: order.order_number,
          total: order.total,
          farm_name: farmDoc.data()?.name || 'Unknown',
          market_name: marketDoc.data()?.name || 'Unknown',
        };
      }),
    );

    return { deliveries: deliveries.filter(Boolean) };
  });

  // PUT /api/deliveries/:id/status
  app.put<{ Params: { id: string } }>('/:id/status', { preHandler: [auth, adminOnly] }, async (request, reply) => {
    const schema = z.object({
      status: z.enum(['scheduled', 'in_transit', 'completed', 'failed']),
    });
    const { status } = schema.parse(request.body);

    const ref = app.db.collection('deliveries').doc(request.params.id);
    const doc = await ref.get();
    if (!doc.exists) return reply.notFound('Delivery not found');

    const updates: Record<string, unknown> = { status };
    if (status === 'completed') updates.completed_at = new Date();

    await ref.update(updates);
    const updated = await ref.get();
    return { id: updated.id, ...updated.data() };
  });
}
