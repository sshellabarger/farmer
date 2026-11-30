'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';

/**
 * Admin: wholesale fees (percent and flat) and delivery fees.
 *
 * Each rule is a fee_rules record on the API. A rule with neither a percent
 * nor a flat amount is a placeholder and is never charged. Rules sharing a
 * code are versions of one fee; a farm- or buyer-specific rule overrides the
 * general one. Changes apply to orders placed on or after "Starts".
 */

interface FeeRule {
  id: string;
  name: string;
  code: string;
  percent: number | null;
  flat_cents: number | null;
  payer: 'buyer' | 'farmer';
  applies_to: 'all' | 'delivery' | 'farm_pickup';
  per: 'order' | 'buyer_delivery_day' | 'farm_pickup_day';
  farm_id?: string | null;
  buyer_id?: string | null;
  effective_from: string;
  effective_to?: string | null;
  active: boolean;
}

interface Party { id: string; name: string }

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });

const blank = (): FeeRule => ({
  id: '',
  name: '',
  code: '',
  percent: null,
  flat_cents: null,
  payer: 'buyer',
  applies_to: 'all',
  per: 'order',
  farm_id: null,
  buyer_id: null,
  effective_from: today(),
  effective_to: null,
  active: true,
});

const money = (cents: number | null) => (cents == null ? '' : `$${(cents / 100).toFixed(2)}`);

function describe(r: FeeRule): string {
  const parts = [r.percent != null ? `${r.percent}%` : '', money(r.flat_cents)].filter(Boolean);
  return parts.length ? parts.join(' + ') : 'Not set';
}

const label = 'font-sans text-[12px] font-semibold text-text-muted uppercase tracking-wide block mb-1';
const input = 'w-full rounded-lg border border-border px-3 py-2 font-sans text-[14px] bg-white';

export function FeeRulesAdmin() {
  const [rules, setRules] = useState<FeeRule[]>([]);
  const [farms, setFarms] = useState<Party[]>([]);
  const [buyers, setBuyers] = useState<Party[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<FeeRule | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [r, f, m] = await Promise.all([
        api.getFeeRules(),
        api.getAllFarms().catch(() => ({ farms: [] })),
        api.getAllMarkets().catch(() => ({ markets: [] })),
      ]);
      setRules(r.rules || []);
      setFarms((f.farms || []).map((x: any) => ({ id: x.id, name: x.name })));
      setBuyers((m.markets || []).map((x: any) => ({ id: x.id, name: x.name })));
    } catch (err) {
      console.error('Failed to load fee rules:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const nameOf = (list: Party[], id?: string | null) => (id ? list.find(p => p.id === id)?.name || 'Unknown' : null);

  const startNew = (kind: 'all' | 'delivery' | 'farm_pickup') => {
    setIsNew(true);
    setProblems([]);
    const preset: Partial<FeeRule> =
      kind === 'delivery' ? { name: 'Delivery fee', code: 'delivery', applies_to: 'delivery', per: 'buyer_delivery_day' }
      : kind === 'farm_pickup' ? { name: 'Farm pickup fee', code: 'farm-pickup', payer: 'farmer', applies_to: 'farm_pickup', per: 'farm_pickup_day' }
      : {};
    setEditing({ ...blank(), ...preset });
  };

  const startEdit = (r: FeeRule) => {
    setIsNew(false);
    setProblems([]);
    setEditing({ ...r });
  };

  const save = async () => {
    if (!editing) return;
    setSaving(true);
    setProblems([]);
    const id = editing.id || `${editing.code.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString(36)}`;
    const { id: _ignored, ...body } = editing;
    try {
      await api.saveFeeRule(id, {
        ...body,
        name: body.name.trim(),
        code: body.code.trim(),
        farm_id: body.farm_id || null,
        buyer_id: body.buyer_id || null,
        effective_to: body.effective_to || null,
      });
      setEditing(null);
      await load();
    } catch (err: any) {
      setProblems([err?.message || 'Could not save this fee.']);
    } finally {
      setSaving(false);
    }
  };

  const set = <K extends keyof FeeRule>(k: K, v: FeeRule[K]) => setEditing(e => (e ? { ...e, [k]: v } : e));

  const general = rules.filter(r => r.applies_to === 'all');
  const delivery = rules.filter(r => r.applies_to === 'delivery');
  const farmPickup = rules.filter(r => r.applies_to === 'farm_pickup');
  const chargedText = (per: FeeRule['per']) =>
    per === 'buyer_delivery_day' ? 'Once per buyer per delivery day' : per === 'farm_pickup_day' ? 'Once per farm per pickup day' : 'Every order';

  const table = (list: FeeRule[]) => (
    <div className="bg-white rounded-xl border border-border-light overflow-x-auto" style={{ boxShadow: '0 1px 3px rgba(0,0,0,0.04)' }}>
      {list.length === 0 ? (
        <div className="px-4 py-6 text-sm text-text-muted">None yet.</div>
      ) : (
        <table className="w-full text-left font-sans text-[13px]">
          <thead>
            <tr style={{ background: '#F7F4EE' }}>
              {['Fee', 'Amount', 'Paid by', 'Charged', 'For', 'Dates', 'Status', ''].map(h => (
                <th key={h} className="px-3 py-2 font-semibold text-text-muted">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {list.map(r => (
              <tr key={r.id} className="border-t border-border-light">
                <td className="px-3 py-2 font-medium text-text">{r.name}</td>
                <td className="px-3 py-2 font-mono">{describe(r)}</td>
                <td className="px-3 py-2 capitalize">{r.payer === 'farmer' ? 'Farm (off payout)' : 'Buyer (on invoice)'}</td>
                <td className="px-3 py-2">{chargedText(r.per)}</td>
                <td className="px-3 py-2">{nameOf(farms, r.farm_id) || nameOf(buyers, r.buyer_id) || 'Everyone'}</td>
                <td className="px-3 py-2 font-mono text-[12px]">{r.effective_from}{r.effective_to ? ` to ${r.effective_to}` : ' on'}</td>
                <td className="px-3 py-2">{r.active ? 'On' : 'Off'}</td>
                <td className="px-3 py-2">
                  <button onClick={() => startEdit(r)} className="text-[13px] font-semibold cursor-pointer bg-transparent border-none" style={{ color: '#2A5E33' }}>Edit</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );

  if (loading) return <div className="text-sm text-text-muted py-10 text-center">Loading fees...</div>;

  return (
    <div className="space-y-6">
      <div>
        <div className="flex items-center justify-between mb-2">
          <h2 className="font-display font-bold text-lg" style={{ color: '#1B3F24' }}>Wholesale fees</h2>
          <button onClick={() => startNew('all')} className="px-3 py-1.5 rounded-lg text-sm font-semibold cursor-pointer border-none text-white" style={{ background: '#2A5E33' }}>Add fee</button>
        </div>
        <p className="text-sm mb-3" style={{ color: '#8a7e72' }}>A percent of the farm's subtotal, a flat amount, or both. Applies to every order.</p>
        {table(general)}
      </div>

      <div>
        <div className="flex items-center justify-between mb-2">
          <h2 className="font-display font-bold text-lg" style={{ color: '#1B3F24' }}>Delivery fees</h2>
          <button onClick={() => startNew('delivery')} className="px-3 py-1.5 rounded-lg text-sm font-semibold cursor-pointer border-none text-white" style={{ background: '#2A5E33' }}>Add delivery fee</button>
        </div>
        <p className="text-sm mb-3" style={{ color: '#8a7e72' }}>Charged to buyers on orders Little Farm Stop delivers, not on orders they collect at the store.</p>
        {table(delivery)}
      </div>

      <div>
        <div className="flex items-center justify-between mb-2">
          <h2 className="font-display font-bold text-lg" style={{ color: '#1B3F24' }}>Farm pickup fees</h2>
          <button onClick={() => startNew('farm_pickup')} className="px-3 py-1.5 rounded-lg text-sm font-semibold cursor-pointer border-none text-white" style={{ background: '#2A5E33' }}>Add pickup fee</button>
        </div>
        <p className="text-sm mb-3" style={{ color: '#8a7e72' }}>Charged to a farm when it asks Little Farm Stop to collect an order instead of dropping it off. Taken off the farm's payout.</p>
        {table(farmPickup)}
      </div>

      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.4)' }}>
          <div className="bg-white rounded-2xl w-full max-w-[560px] max-h-[90vh] overflow-y-auto p-6 space-y-4">
            <h3 className="font-display font-bold text-lg" style={{ color: '#1B3F24' }}>{isNew ? 'New fee' : `Edit ${editing.name}`}</h3>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={label}>Name on invoice</label>
                <input className={input} value={editing.name} onChange={e => set('name', e.target.value)} />
              </div>
              <div>
                <label className={label}>Code</label>
                <input className={input} value={editing.code} disabled={!isNew} onChange={e => set('code', e.target.value)} />
              </div>
              <div>
                <label className={label}>Percent</label>
                <input className={input} type="number" step="0.1" min="0" max="99" placeholder="None"
                  value={editing.percent ?? ''} onChange={e => set('percent', e.target.value === '' ? null : Number(e.target.value))} />
              </div>
              <div>
                <label className={label}>Flat amount ($)</label>
                <input className={input} type="number" step="0.01" min="0" placeholder="None"
                  value={editing.flat_cents == null ? '' : (editing.flat_cents / 100).toFixed(2)}
                  onChange={e => set('flat_cents', e.target.value === '' ? null : Math.round(Number(e.target.value) * 100))} />
              </div>
              <div>
                <label className={label}>Paid by</label>
                <select className={input} value={editing.payer} disabled={editing.applies_to === 'farm_pickup'} onChange={e => set('payer', e.target.value as FeeRule['payer'])}>
                  <option value="buyer">Buyer (on invoice)</option>
                  <option value="farmer">Farm (off payout)</option>
                </select>
              </div>
              <div>
                <label className={label}>Applies to</label>
                <select className={input} value={editing.applies_to} onChange={e => {
                  const v = e.target.value as FeeRule['applies_to'];
                  setEditing(x => x ? {
                    ...x,
                    applies_to: v,
                    ...(v === 'farm_pickup' ? { payer: 'farmer' as const, per: x.per === 'buyer_delivery_day' ? 'farm_pickup_day' as const : x.per } : {}),
                    ...(v !== 'farm_pickup' && x.per === 'farm_pickup_day' ? { per: 'order' as const } : {}),
                    ...(v !== 'delivery' && x.per === 'buyer_delivery_day' ? { per: 'order' as const } : {}),
                  } : x);
                }}>
                  <option value="all">All orders</option>
                  <option value="delivery">Delivery orders only</option>
                  <option value="farm_pickup">Farm pickups only</option>
                </select>
              </div>
              <div className="col-span-2">
                <label className={label}>Charged</label>
                <select className={input} value={editing.per} onChange={e => set('per', e.target.value as FeeRule['per'])}>
                  <option value="order">On every order</option>
                  {editing.applies_to === 'delivery' && <option value="buyer_delivery_day">Once per buyer per delivery day</option>}
                  {editing.applies_to === 'farm_pickup' && <option value="farm_pickup_day">Once per farm per pickup day</option>}
                </select>
              </div>
              <div>
                <label className={label}>Only for farm</label>
                <select className={input} value={editing.farm_id || ''} onChange={e => set('farm_id', e.target.value || null)}>
                  <option value="">All farms</option>
                  {farms.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
                </select>
              </div>
              <div>
                <label className={label}>Only for buyer</label>
                <select className={input} value={editing.buyer_id || ''} onChange={e => set('buyer_id', e.target.value || null)}>
                  <option value="">All buyers</option>
                  {buyers.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </div>
              <div>
                <label className={label}>Starts</label>
                <input className={input} type="date" value={editing.effective_from} onChange={e => set('effective_from', e.target.value)} />
              </div>
              <div>
                <label className={label}>Ends (optional)</label>
                <input className={input} type="date" value={editing.effective_to || ''} onChange={e => set('effective_to', e.target.value || null)} />
              </div>
            </div>

            <label className="flex items-center gap-2 font-sans text-[14px]">
              <input type="checkbox" checked={editing.active} onChange={e => set('active', e.target.checked)} />
              Fee is on
            </label>

            <p className="text-[12px]" style={{ color: '#8a7e72' }}>
              Changes apply to orders placed on or after the start date. Orders already placed keep the fees they had.
            </p>

            {problems.length > 0 && (
              <div className="rounded-lg px-3 py-2 text-[13px]" style={{ background: '#FDECEA', color: '#9B2C2C' }}>
                {problems.map(p => <div key={p}>{p}</div>)}
              </div>
            )}

            <div className="flex justify-end gap-2">
              <button onClick={() => setEditing(null)} className="px-4 py-2 rounded-lg text-sm font-semibold cursor-pointer border-none" style={{ background: '#F2EEE5', color: '#5C5C5C' }}>Cancel</button>
              <button onClick={save} disabled={saving} className="px-4 py-2 rounded-lg text-sm font-semibold cursor-pointer border-none text-white" style={{ background: '#2A5E33', opacity: saving ? 0.6 : 1 }}>
                {saving ? 'Saving...' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
