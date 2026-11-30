'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, type TaxReviewRow } from '@/lib/api';

/**
 * Admin: buyers' sales tax exemption certificates. Buyers send details and a
 * signed certificate at sign-up, in Settings or by text; staff open the file,
 * check the name, address and permit number against it, and mark it verified.
 * A buyer can't place wholesale orders until then.
 */

const STATE: Record<TaxReviewRow['state'], { text: string; color: string; bg: string }> = {
  not_verified: { text: 'Needs checking', color: '#b45309', bg: '#fef3c7' },
  lapsed: { text: 'Lapsed', color: '#dc2626', bg: '#fef2f2' },
  renew_soon: { text: 'Renew soon', color: '#b45309', bg: '#fef3c7' },
  missing: { text: 'Nothing on file', color: '#6b7280', bg: '#f3f4f6' },
  taxable: { text: 'Taxable', color: '#6b7280', bg: '#f3f4f6' },
  ok: { text: 'Verified', color: '#21512C', bg: '#ecfdf5' },
};

const CERT: Record<string, string> = {
  'ST-391': 'Arkansas ST-391',
  'SST-F0003': 'SST F0003',
  out_of_state_permit: 'Out-of-state permit',
};

const input = 'w-full rounded-lg border border-border px-3 py-2 font-sans text-[14px] bg-white';
const label = 'font-sans text-[12px] font-semibold text-text-muted uppercase tracking-wide block mb-1';

function Row({ b, onSaved }: { b: TaxReviewRow; onSaved: () => void }) {
  const [open, setOpen] = useState(b.state === 'not_verified');
  const [certType, setCertType] = useState(b.certificate_type ?? '');
  const [signed, setSigned] = useState(b.signed_date ?? '');
  const [permit, setPermit] = useState(b.permit_number ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const s = STATE[b.state];

  async function save(verified: boolean) {
    if (verified && (!certType || !signed)) { setErr('Choose the certificate type and the date signed first.'); return; }
    setBusy(true); setErr('');
    try {
      await api.setBuyerTaxExempt(b.id, {
        status: b.status ?? 'exempt_resale',
        certificate_type: certType || null,
        signed_date: signed || null,
        permit_number: permit.trim() || null,
        legal_name: b.legal_name,
        legal_address: b.legal_address,
        verified,
      });
      onSaved();
    } catch (e: any) {
      setErr(e.message || 'Could not save');
    } finally {
      setBusy(false);
    }
  }

  async function openFile() {
    setErr('');
    try { await api.openTaxCertificate(b.id); } catch (e: any) { setErr(e.message); }
  }

  return (
    <div className="border border-border rounded-xl bg-white">
      <button onClick={() => setOpen(!open)} className="w-full flex items-center justify-between gap-3 px-4 py-3 bg-transparent border-none cursor-pointer text-left">
        <span className="font-sans font-semibold text-[15px] text-text">{b.name}</span>
        <span className="text-[12px] font-bold px-2.5 py-1 rounded-full" style={{ color: s.color, background: s.bg }}>{s.text}</span>
      </button>
      {open && (
        <div className="px-4 pb-4 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-[13px] text-text-soft">
            <div><b>Reason:</b> {b.status === 'exempt_resale' ? 'Resale' : b.status === 'exempt_other' ? 'Nonprofit, school or government' : 'Not given'}</div>
            <div><b>Legal name:</b> {b.legal_name || 'Not given'}</div>
            <div className="sm:col-span-2"><b>Address:</b> {b.legal_address || 'Not given'}</div>
            <div><b>Certificate file:</b> {b.has_certificate ? 'Uploaded' : 'Not uploaded'}</div>
            <div><b>Last order:</b> {b.last_order_at ? b.last_order_at.slice(0, 10) : 'None yet'}</div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className={label}>Certificate</label>
              <select value={certType} onChange={(e) => setCertType(e.target.value)} className={input}>
                <option value="">Choose</option>
                {Object.entries(CERT).map(([v, t]) => <option key={v} value={v}>{t}</option>)}
              </select>
            </div>
            <div>
              <label className={label}>Date signed</label>
              <input type="date" value={signed} onChange={(e) => setSigned(e.target.value)} className={input} />
            </div>
            <div>
              <label className={label}>Permit number</label>
              <input value={permit} onChange={(e) => setPermit(e.target.value)} className={input} autoComplete="off" />
            </div>
          </div>
          {err && <div className="text-[13px] text-red-500">{err}</div>}
          <div className="flex flex-wrap gap-2">
            {b.has_certificate && (
              <button onClick={openFile} className="px-4 py-2 rounded-lg text-sm font-semibold border border-border bg-white cursor-pointer">Open certificate</button>
            )}
            <button onClick={() => save(true)} disabled={busy} className="px-4 py-2 rounded-lg text-sm font-semibold text-white border-none cursor-pointer disabled:opacity-40" style={{ background: '#2A5E33' }}>
              Mark verified
            </button>
            {b.state === 'ok' || b.state === 'renew_soon' ? (
              <button onClick={() => save(false)} disabled={busy} className="px-4 py-2 rounded-lg text-sm font-semibold border border-border bg-white cursor-pointer disabled:opacity-40">
                Remove verification
              </button>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

export function TaxExemptAdmin() {
  const [rows, setRows] = useState<TaxReviewRow[] | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    api.getTaxReview().then((r) => setRows(r.buyers)).catch((e) => setError(e.message || 'Could not load buyers'));
  }, []);
  useEffect(load, [load]);

  const waiting = rows?.filter((r) => r.state === 'not_verified').length ?? 0;
  return (
    <section>
      <h2 className="font-display text-xl font-semibold text-text mb-1">Tax exemptions</h2>
      <p className="font-sans text-[14px] text-text-soft mb-4">
        Buyers can&apos;t order until their certificate is verified. It lapses 12 months after their last order.
        {rows && ` ${waiting} waiting for a check.`}
      </p>
      {error && <div className="text-sm text-red-500 mb-3">{error}</div>}
      {!rows && !error && <div className="text-sm text-text-muted">Loading…</div>}
      <div className="space-y-2">
        {rows?.map((b) => <Row key={`${b.id}-${b.state}-${b.verified_at}`} b={b} onSaved={load} />)}
      </div>
    </section>
  );
}
