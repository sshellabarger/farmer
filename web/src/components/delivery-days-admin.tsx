'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';

/**
 * Admin: SJCA's standard days. Farms drop off at Little Farm Stop on drop-off
 * days, or Little Farm Stop collects on pickup days. Buyers get their orders
 * on delivery days (delivered, or collected at the store). Each order is set
 * to a delivery day, and the farm brings it in on the last drop-off day on or
 * before it that is past the order cutoff.
 */

const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const;
type Weekday = (typeof WEEKDAYS)[number];

interface Schedule {
  dropoff_days: Weekday[];
  dropoff_window: string | null;
  pickup_days: Weekday[];
  pickup_window: string | null;
  buyer_days: Weekday[];
  buyer_window: string | null;
  cutoff_hours: number;
}

interface Plan { buyer_day: string; dropoff_day: string; pickup_day: string | null }

// Scott's days (Nov 29): farms Tuesday and Thursday, buyers Wednesday and Friday.
// Shown until a schedule is saved; nothing applies to orders until Save.
const empty: Schedule = {
  dropoff_days: ['tuesday', 'thursday'], dropoff_window: null,
  pickup_days: ['tuesday', 'thursday'], pickup_window: null,
  buyer_days: ['wednesday', 'friday'], buyer_window: null,
  cutoff_hours: 24,
};

const label = 'font-sans text-[12px] font-semibold text-text-muted uppercase tracking-wide block mb-1';
const input = 'w-full rounded-lg border border-border px-3 py-2 font-sans text-[14px] bg-white';

export const dayName = (day: string) =>
  new Date(`${day}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

export function DeliveryDaysAdmin() {
  const [s, setS] = useState<Schedule>(empty);
  const [next, setNext] = useState<Plan[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [saved, setSaved] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api.getSchedule();
      if (r.schedule) { setS({ ...empty, ...r.schedule }); setSaved(true); }
      setNext(r.next_days || []);
    } catch (err) {
      console.error('Failed to load delivery days:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const toggle = (k: 'dropoff_days' | 'pickup_days' | 'buyer_days', d: Weekday) =>
    setS(x => ({ ...x, [k]: x[k].includes(d) ? x[k].filter(y => y !== d) : [...x[k], d] }));

  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const r = await api.saveSchedule({
        ...s,
        dropoff_window: s.dropoff_window?.trim() || null,
        pickup_window: s.pickup_window?.trim() || null,
        buyer_window: s.buyer_window?.trim() || null,
      });
      setNext(r.next_days || []);
      setSaved(true);
      setMessage({ ok: true, text: 'Saved. New orders use these days.' });
    } catch (err: any) {
      setMessage({ ok: false, text: err?.message || 'Could not save these days.' });
    } finally {
      setSaving(false);
    }
  };

  const row = (title: string, help: string, k: 'dropoff_days' | 'pickup_days' | 'buyer_days', w: 'dropoff_window' | 'pickup_window' | 'buyer_window') => (
    <div className="py-3 border-t border-border-light first:border-t-0">
      <div className="font-sans text-[14px] font-semibold text-text">{title}</div>
      <div className="text-[12px] mb-2" style={{ color: '#8a7e72' }}>{help}</div>
      <div className="flex flex-wrap gap-1.5 mb-2">
        {WEEKDAYS.map(d => {
          const on = s[k].includes(d);
          return (
            <button key={d} onClick={() => toggle(k, d)}
              className="px-3 py-1.5 rounded-lg text-[13px] font-semibold cursor-pointer border-none capitalize"
              style={{ background: on ? '#2A5E33' : '#F2EEE5', color: on ? '#fff' : '#5C5C5C' }}>
              {d.slice(0, 3)}
            </button>
          );
        })}
      </div>
      <div className="max-w-[240px]">
        <label className={label}>Time window</label>
        <input className={input} placeholder="e.g. 8am-11am" value={s[w] ?? ''} onChange={e => setS(x => ({ ...x, [w]: e.target.value }))} />
      </div>
    </div>
  );

  if (loading) return <div className="text-sm text-text-muted py-6 text-center">Loading days...</div>;

  return (
    <div>
      <h2 className="font-display font-bold text-lg mb-2" style={{ color: '#1B3F24' }}>Delivery days</h2>
      <p className="text-sm mb-3" style={{ color: '#8a7e72' }}>
        Every order goes to a delivery day. The farm brings it in on the last drop-off day before that, or Little Farm Stop collects it on a pickup day.
      </p>
      {!saved && (
        <div className="rounded-lg px-3 py-2 mb-3 text-[13px]" style={{ background: '#FFF6E0', color: '#7A5A00' }}>
          These days are not saved yet. Orders keep the old timing until you press Save days.
        </div>
      )}
      <div className="bg-white rounded-xl border border-border-light px-4 py-2" style={{ boxShadow: '0 1px 3px rgba(0,0,0,0.04)' }}>
        {row('Farm drop-off days', 'Farms bring orders to Little Farm Stop.', 'dropoff_days', 'dropoff_window')}
        {row('Farm pickup days', 'Little Farm Stop collects from farms that ask for a pickup.', 'pickup_days', 'pickup_window')}
        {row('Delivery days', 'Buyers get their orders: delivered, or collected at the store.', 'buyer_days', 'buyer_window')}
        <div className="py-3 border-t border-border-light max-w-[240px]">
          <label className={label}>Order cutoff (hours before the farm day)</label>
          <input className={input} type="number" min="0" max="168" value={s.cutoff_hours}
            onChange={e => setS(x => ({ ...x, cutoff_hours: Math.max(0, Math.round(Number(e.target.value) || 0)) }))} />
        </div>
      </div>

      {next.length > 0 && (
        <div className="mt-3 text-[13px]" style={{ color: '#5C5C5C' }}>
          <div className="font-semibold mb-1">An order placed now would go:</div>
          {next.map(p => (
            <div key={p.buyer_day}>
              {dayName(p.buyer_day)} delivery, farm drops off {dayName(p.dropoff_day)}{p.pickup_day ? ` (or pickup ${dayName(p.pickup_day)})` : ''}
            </div>
          ))}
        </div>
      )}

      {message && (
        <div className="mt-3 rounded-lg px-3 py-2 text-[13px]" style={{ background: message.ok ? '#E8F3EA' : '#FDECEA', color: message.ok ? '#1B3F24' : '#9B2C2C' }}>
          {message.text}
        </div>
      )}

      <div className="mt-3">
        <button onClick={save} disabled={saving} className="px-4 py-2 rounded-lg text-sm font-semibold cursor-pointer border-none text-white" style={{ background: '#2A5E33', opacity: saving ? 0.6 : 1 }}>
          {saving ? 'Saving...' : 'Save days'}
        </button>
      </div>
    </div>
  );
}
