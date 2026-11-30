'use client';

import { useState } from 'react';
import { api, type TaxExemptInput, type TaxStatus } from '@/lib/api';

/**
 * A buyer's sales tax exemption details. Wholesale orders through Little Farm
 * Stop are tax exempt, so SJCA needs a signed certificate on file and checks
 * it before the first order. Used at sign-up and in Settings.
 */

export type TaxForm = {
  status: '' | 'exempt_resale' | 'exempt_other';
  certificate_type: '' | 'ST-391' | 'SST-F0003' | 'out_of_state_permit';
  legal_name: string;
  legal_address: string;
  permit_number: string;
  signed_date: string;
};

export const emptyTaxForm: TaxForm = {
  status: '', certificate_type: '', legal_name: '', legal_address: '', permit_number: '', signed_date: '',
};

export function taxFormFrom(t: any): TaxForm {
  if (!t) return emptyTaxForm;
  return {
    status: t.status === 'exempt_resale' || t.status === 'exempt_other' ? t.status : '',
    certificate_type: t.certificate_type ?? '',
    legal_name: t.legal_name ?? '',
    legal_address: t.legal_address ?? '',
    permit_number: t.permit_number ?? '',
    signed_date: t.signed_date ?? '',
  };
}

/** The input to send, or null when the buyer chose to add it later. */
export function taxInputFrom(f: TaxForm): TaxExemptInput | null {
  if (!f.status) return null;
  return {
    status: f.status,
    certificate_type: f.certificate_type || null,
    legal_name: f.legal_name.trim() || null,
    legal_address: f.legal_address.trim() || null,
    permit_number: f.permit_number.trim() || null,
    signed_date: f.signed_date || null,
  };
}

export const CERT_ACCEPT = 'application/pdf,image/jpeg,image/png,image/heic,image/heif,image/webp';

const inputCls =
  'w-full px-4 py-3 border border-earth-200 rounded-xl text-[15px] focus:outline-none focus:border-green-500 focus:ring-2 focus:ring-green-100 bg-white';
const labelCls = 'block text-xs font-bold text-text-muted uppercase tracking-[0.08em] mb-1.5';

export function TaxExemptFields({
  value,
  onChange,
  file,
  onFile,
  allowLater = false,
}: {
  value: TaxForm;
  onChange: (v: TaxForm) => void;
  file?: File | null;
  onFile?: (f: File | null) => void;
  allowLater?: boolean;
}) {
  const set = (k: keyof TaxForm) => (e: { target: { value: string } }) => onChange({ ...value, [k]: e.target.value } as TaxForm);
  const show = !!value.status;
  return (
    <div className="space-y-4">
      <div>
        <label className={labelCls}>Why are your purchases tax exempt?</label>
        <select value={value.status} onChange={set('status')} className={inputCls}>
          <option value="">{allowLater ? "I'll add this later" : 'Choose one'}</option>
          <option value="exempt_resale">We resell the food (grocery, restaurant, market)</option>
          <option value="exempt_other">Nonprofit, school or government buyer</option>
        </select>
      </div>

      {show && (
        <>
          <div>
            <label className={labelCls}>Certificate</label>
            <select value={value.certificate_type} onChange={set('certificate_type')} className={inputCls}>
              <option value="">Not sure</option>
              <option value="ST-391">Arkansas Exemption Certificate (ST-391)</option>
              <option value="SST-F0003">Streamlined Sales Tax certificate (F0003)</option>
              <option value="out_of_state_permit">Another state&apos;s resale permit</option>
            </select>
          </div>
          <div>
            <label className={labelCls}>Legal business name</label>
            <input value={value.legal_name} onChange={set('legal_name')} className={inputCls} placeholder="As it appears on the certificate" />
          </div>
          <div>
            <label className={labelCls}>Business address on the certificate</label>
            <input value={value.legal_address} onChange={set('legal_address')} className={inputCls} />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>Permit number</label>
              <input value={value.permit_number} onChange={set('permit_number')} className={inputCls} autoComplete="off" />
            </div>
            <div>
              <label className={labelCls}>Date signed</label>
              <input type="date" value={value.signed_date} onChange={set('signed_date')} className={inputCls} />
            </div>
          </div>
          {onFile && (
            <div>
              <label className={labelCls}>Signed certificate (PDF or photo)</label>
              <input
                type="file"
                accept={CERT_ACCEPT}
                onChange={(e) => onFile(e.target.files?.[0] ?? null)}
                className="block w-full text-sm text-text-soft file:mr-3 file:py-2 file:px-4 file:rounded-full file:border-0 file:bg-green-50 file:text-green-700 file:font-semibold"
              />
              {file && <div className="text-xs text-text-muted mt-1">{file.name}</div>}
            </div>
          )}
          <p className="text-xs text-text-muted m-0">
            Only SJCA staff see your permit number and certificate. They&apos;ll check it before your first order.
          </p>
        </>
      )}
    </div>
  );
}

function statusLine(s: TaxStatus | null | undefined): { text: string; tone: string } {
  if (!s || !s.on_file) return { text: 'Not on file yet. Add it to start ordering.', tone: '#b45309' };
  if (s.can_order) return s.renew_soon
    ? { text: 'Verified. It lapses soon if you don’t order; sign a new one to be safe.', tone: '#b45309' }
    : { text: 'Verified by SJCA. You can order.', tone: '#21512C' };
  if (s.reason === 'lapsed') return { text: 'Lapsed after 12 months with no order. Please sign a new certificate.', tone: '#dc2626' };
  return {
    text: s.certificate_uploaded ? 'Waiting for SJCA to check it.' : 'Waiting for your signed certificate. Upload it below.',
    tone: '#b45309',
  };
}

/** Settings card: shows where the buyer stands and lets it update details or upload a certificate. */
export function TaxExemptCard({ market }: { market: any }) {
  const [form, setForm] = useState<TaxForm>(taxFormFrom(market.tax_exempt));
  const [status, setStatus] = useState<TaxStatus | null>(market.tax_status ?? null);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const line = statusLine(status);

  async function save() {
    const input = taxInputFrom(form);
    if (!input && !file) { setMsg({ ok: false, text: 'Choose why your purchases are tax exempt first.' }); return; }
    setBusy(true); setMsg(null);
    try {
      if (input) setStatus((await api.saveTaxExempt(input)).tax_status);
      if (file) { setStatus((await api.uploadTaxCertificate(file)).tax_status); setFile(null); }
      setMsg({ ok: true, text: 'Saved. SJCA staff will check it.' });
    } catch (e: any) {
      setMsg({ ok: false, text: e.message || 'Could not save' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="bg-white rounded-2xl border border-earth-200 p-5 sm:p-6">
      <h3 className="font-display font-semibold text-lg text-text mb-1">Sales tax exemption</h3>
      <p className="text-sm mb-4" style={{ color: line.tone }}>{line.text}</p>
      <TaxExemptFields value={form} onChange={setForm} file={file} onFile={setFile} />
      {msg && (
        <div className={`mt-4 px-3 py-2 rounded-lg text-sm ${msg.ok ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-500'}`}>{msg.text}</div>
      )}
      <p className="text-xs text-text-muted mt-4 mb-3">Saving any change sends it back to SJCA to check again.</p>
      <button
        onClick={save}
        disabled={busy}
        className="px-6 py-3 text-white rounded-full font-bold text-sm border-none cursor-pointer disabled:opacity-40"
        style={{ background: 'linear-gradient(135deg, #21512C 0%, #3D7A47 100%)' }}
      >
        {busy ? 'Saving…' : 'Save tax details'}
      </button>
    </div>
  );
}
