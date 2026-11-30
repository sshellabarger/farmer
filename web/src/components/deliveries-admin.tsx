'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { dayName } from '@/components/delivery-days-admin';

/**
 * Admin: what moves each day, from Square. Coming in: orders farms drop off
 * at Little Farm Stop or that the store collects. Going out: buyer deliveries.
 * Checking an order in marks it at the store (short items fixed, buyer
 * invoiced); Delivered closes the delivery.
 */

interface In {
  order_id: string; order_number: string; status: string; total: number; items: number;
  how: 'dropoff' | 'pickup'; day: string | null; farm_name: string; farm_phone?: string | null; farm_address: string | null;
}
interface Out {
  order_id: string; order_number: string; status: string; total: number; items: number;
  day: string | null; buyer_name: string; buyer_phone?: string | null; buyer_address: string | null; farm_name: string; ready: boolean;
}

const btn = 'px-3 py-1.5 rounded-lg text-[13px] font-semibold cursor-pointer border-none text-white';

function groupByDay<T extends { day: string | null }>(list: T[]): Array<[string, T[]]> {
  const m = new Map<string, T[]>();
  for (const x of list) {
    const k = x.day ?? 'none';
    m.set(k, [...(m.get(k) ?? []), x]);
  }
  return [...m];
}

export function DeliveriesAdmin() {
  const [comingIn, setIn] = useState<In[]>([]);
  const [goingOut, setOut] = useState<Out[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const r = await api.getDeliveryTrips();
      setIn(r.coming_in || []);
      setOut(r.going_out || []);
    } catch (err: any) {
      setError(err?.message || 'Could not load deliveries.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const move = async (orderId: string, status: 'in_transit' | 'delivered') => {
    setBusy(orderId);
    setError(null);
    try {
      await api.updateOrderStatus(orderId, status);
      await load();
    } catch (err: any) {
      setError(err?.message || 'Could not update the order.');
    } finally {
      setBusy(null);
    }
  };

  const heading = (day: string) => (
    <div className="font-sans text-[13px] font-semibold mt-3 mb-1" style={{ color: '#1B3F24' }}>
      {day === 'none' ? 'No day set' : dayName(day)}
    </div>
  );

  const card = 'bg-white rounded-xl border border-border-light px-4 py-3 mb-2 flex flex-wrap items-center justify-between gap-2';

  if (loading) return <div className="text-sm text-text-muted py-10 text-center">Loading deliveries...</div>;

  return (
    <div className="space-y-6">
      {error && <div className="rounded-lg px-3 py-2 text-[13px]" style={{ background: '#FDECEA', color: '#9B2C2C' }}>{error}</div>}

      <div>
        <h2 className="font-display font-bold text-lg mb-1" style={{ color: '#1B3F24' }}>Coming in from farms</h2>
        <p className="text-sm" style={{ color: '#8a7e72' }}>Check an order in when it reaches Little Farm Stop. That fixes any short items and sends the buyer's invoice.</p>
        {comingIn.length === 0 && <div className="text-sm text-text-muted py-4">Nothing waiting.</div>}
        {groupByDay(comingIn).map(([day, list]) => (
          <div key={day}>
            {heading(day)}
            {list.map(o => (
              <div key={o.order_id} className={card}>
                <div className="font-sans text-[13px]">
                  <div className="font-semibold text-text">{o.farm_name} · {o.order_number}</div>
                  <div style={{ color: '#5C5C5C' }}>
                    {o.how === 'pickup' ? `Pickup${o.farm_address ? ` at ${o.farm_address}` : ''}` : 'Farm drops off'}
                    {o.farm_phone ? ` · ${o.farm_phone}` : ''} · {o.items} items · ${o.total.toFixed(2)}
                  </div>
                </div>
                <button disabled={busy === o.order_id} onClick={() => move(o.order_id, 'in_transit')} className={btn} style={{ background: '#2A5E33', opacity: busy === o.order_id ? 0.6 : 1 }}>
                  Check in
                </button>
              </div>
            ))}
          </div>
        ))}
      </div>

      <div>
        <h2 className="font-display font-bold text-lg mb-1" style={{ color: '#1B3F24' }}>Going out to buyers</h2>
        <p className="text-sm" style={{ color: '#8a7e72' }}>Deliveries from Little Farm Stop. An order can go out once it is checked in.</p>
        {goingOut.length === 0 && <div className="text-sm text-text-muted py-4">No deliveries scheduled.</div>}
        {groupByDay(goingOut).map(([day, list]) => (
          <div key={day}>
            {heading(day)}
            {list.map(o => (
              <div key={o.order_id} className={card}>
                <div className="font-sans text-[13px]">
                  <div className="font-semibold text-text">{o.buyer_name} · {o.order_number}</div>
                  <div style={{ color: '#5C5C5C' }}>
                    {o.buyer_address ?? 'No address on file'}{o.buyer_phone ? ` · ${o.buyer_phone}` : ''} · from {o.farm_name}
                  </div>
                </div>
                {o.ready ? (
                  <button disabled={busy === o.order_id} onClick={() => move(o.order_id, 'delivered')} className={btn} style={{ background: '#2A5E33', opacity: busy === o.order_id ? 0.6 : 1 }}>
                    Delivered
                  </button>
                ) : (
                  <span className="text-[12px] font-semibold" style={{ color: '#8a7e72' }}>Not checked in yet</span>
                )}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
