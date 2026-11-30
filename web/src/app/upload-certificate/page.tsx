'use client';

import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { CERT_ACCEPT } from '@/components/tax-exempt';

/** Token link sent by text: a buyer uploads its signed sales tax exemption certificate. */
function UploadCertificateContent() {
  const params = useSearchParams();
  const token = params.get('token') || '';
  const [marketName, setMarketName] = useState('your business');
  const [state, setState] = useState<'loading' | 'ready' | 'invalid' | 'uploading' | 'done'>('loading');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!token) { setState('invalid'); return; }
    fetch(`/api/uploads/certificate/${encodeURIComponent(token)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((d) => { setMarketName(d.market_name || 'your business'); setState('ready'); })
      .catch(() => setState('invalid'));
  }, [token]);

  async function handleFile(file: File) {
    setState('uploading');
    setError('');
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch(`/api/uploads/certificate/${encodeURIComponent(token)}`, { method: 'POST', body: fd });
      if (!res.ok) {
        const b = await res.json().catch(() => ({}));
        throw new Error(b.error || `Upload failed (${res.status})`);
      }
      setState('done');
    } catch (e: any) {
      setError(e.message || 'Upload failed');
      setState('ready');
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center px-4" style={{ background: '#faf8f5' }}>
      <div className="w-full max-w-[420px] bg-white rounded-2xl border p-6 shadow-sm" style={{ borderColor: '#E4DFD3' }}>
        <div className="text-center mb-5">
          <div className="text-3xl mb-2">🧾</div>
          <h1 className="font-display text-xl font-extrabold" style={{ color: '#1B3F24' }}>Sales tax exemption certificate</h1>
        </div>

        {state === 'loading' && <p className="text-center text-sm" style={{ color: '#8a7e72' }}>Loading…</p>}

        {state === 'invalid' && (
          <p className="text-center text-sm px-4 py-3 rounded-xl" style={{ background: '#fef2f2', color: '#dc2626' }}>
            This upload link is invalid or has expired. Text us again to get a fresh link.
          </p>
        )}

        {(state === 'ready' || state === 'uploading') && (
          <>
            <p className="text-sm text-center mb-4" style={{ color: '#3d3428' }}>
              Upload the signed certificate for <strong>{marketName}</strong>. A PDF or a clear photo of every page works.
            </p>
            {error && (
              <div className="mb-3 px-3 py-2 rounded-lg text-xs text-center" style={{ background: '#fef2f2', color: '#dc2626' }}>{error}</div>
            )}
            <label
              className="block w-full text-center py-3 rounded-xl text-sm font-semibold text-white cursor-pointer"
              style={{ background: state === 'uploading' ? '#9ca3af' : 'linear-gradient(135deg, #21512C, #3D7A47)' }}
            >
              {state === 'uploading' ? 'Uploading…' : 'Choose a file or take a photo'}
              <input
                type="file"
                accept={CERT_ACCEPT}
                className="hidden"
                disabled={state === 'uploading'}
                onChange={(e) => { const f = e.target.files?.[0]; if (f) handleFile(f); e.target.value = ''; }}
              />
            </label>
            <p className="text-[11px] text-center mt-3" style={{ color: '#8a7e72' }}>
              Only SJCA staff can see this file.
            </p>
          </>
        )}

        {state === 'done' && (
          <div className="text-center">
            <div className="text-4xl mb-2">✅</div>
            <p className="text-sm font-semibold" style={{ color: '#21512C' }}>Certificate received.</p>
            <p className="text-xs mt-2" style={{ color: '#8a7e72' }}>SJCA staff will check it and let you know. You can close this page.</p>
          </div>
        )}
      </div>
    </div>
  );
}

export default function UploadCertificatePage() {
  return (
    <Suspense>
      <UploadCertificateContent />
    </Suspense>
  );
}
