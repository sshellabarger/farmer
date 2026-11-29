import type { Env } from './env.js';

/**
 * The structural send guard (handoff 05 #1).
 *
 * Nothing leaves the app (text, WhatsApp, email, push) unless BOTH hold:
 *   NODE_ENV=production  and  ALLOW_REAL_SENDS=true
 * ALLOW_REAL_SENDS belongs only in a deploy-time env file, never in `.env`.
 * Everywhere else a send is printed to the console and reported as simulated.
 *
 * Every provider function calls `simulateSend` first, so the guard holds even
 * for code that bypasses the `sendSms` choke point.
 *
 * SEND_ALLOWLIST narrows it further for test runs against production: when it
 * is set, a real send goes out only to a listed phone, email or user id.
 */
type GuardEnv = Pick<Env, 'NODE_ENV' | 'ALLOW_REAL_SENDS'> & { SEND_ALLOWLIST?: string };

export function realSendsAllowed(env: Pick<Env, 'NODE_ENV' | 'ALLOW_REAL_SENDS'>): boolean {
  return env.NODE_ENV === 'production' && env.ALLOW_REAL_SENDS === 'true';
}

/** For the few callers with no Env in reach. Unknown values count as "off". */
export function guardEnvFromProcess(): GuardEnv {
  return {
    NODE_ENV: process.env.NODE_ENV === 'production' ? 'production' : 'development',
    ALLOW_REAL_SENDS: process.env.ALLOW_REAL_SENDS === 'true' ? 'true' : 'false',
    SEND_ALLOWLIST: process.env.SEND_ALLOWLIST ?? '',
  };
}

/** Phones compare on their last 10 digits; emails and ids case-insensitively. */
function recipientKey(value: string): string {
  const v = value.trim().toLowerCase();
  if (v.includes('@')) return v;
  const digits = v.replace(/\D/g, '');
  return digits.length >= 10 && /^[+\d\s().-]+$/.test(v) ? digits.slice(-10) : v;
}

/** True when there is no allowlist, or `to` is on it. */
export function onSendAllowlist(env: { SEND_ALLOWLIST?: string }, to: string): boolean {
  const list = (env.SEND_ALLOWLIST ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) return true;
  const key = recipientKey(to);
  return list.some((entry) => recipientKey(entry) === key);
}

/** Keep the last 2 characters so logs never hold a full phone or address. */
function mask(to: string): string {
  return to.length <= 2 ? '**' : `${'*'.repeat(to.length - 2)}${to.slice(-2)}`;
}

/**
 * Returns a simulated message id when real sends are off (the caller must
 * return it without contacting the provider), or null when the send may go out.
 */
export function simulateSend(
  env: GuardEnv,
  channel: 'sms' | 'whatsapp' | 'email' | 'push',
  to: string,
  summary: string,
): string | null {
  if (realSendsAllowed(env) && onSendAllowlist(env, to)) return null;
  const why = realSendsAllowed(env) ? ' (not on SEND_ALLOWLIST)' : '';
  console.log(`[send-guard] ${channel} NOT sent (simulated)${why} to ${mask(to)}: ${summary}`);
  return `simulated-${channel}-${Date.now()}`;
}
