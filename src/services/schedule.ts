import type { Firestore } from 'firebase-admin/firestore';
import { addDays, centralDay, centralMidnight } from '../utils/central-time.js';

/**
 * SJCA's standard days. Farms bring orders to Little Farm Stop on drop-off
 * days, or SJCA collects them on pickup days. Buyers get their orders on
 * buyer days: SJCA delivers, or the buyer collects at the store. Every order
 * is set to a buyer day, and the farm's day is the last drop-off (or pickup)
 * day on or before it that is still far enough ahead to prepare for.
 * Set by an admin in wholesale_settings/schedule. With no buyer days set,
 * orders keep the old per-farm drop-off schedule.
 */

export const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export interface WholesaleSchedule {
  dropoff_days: Weekday[];
  dropoff_window: string | null;
  pickup_days: Weekday[];
  pickup_window: string | null;
  buyer_days: Weekday[];
  buyer_window: string | null;
  /** An order must be placed at least this many hours before its farm day starts. */
  cutoff_hours: number;
}

/** How far ahead to look for a day that works. */
const HORIZON_DAYS = 28;

export async function loadSchedule(db: Firestore): Promise<WholesaleSchedule | null> {
  const d = (await db.collection('wholesale_settings').doc('schedule').get()).data();
  if (!d || !Array.isArray(d.buyer_days) || d.buyer_days.length === 0) return null;
  return {
    dropoff_days: d.dropoff_days ?? [],
    dropoff_window: d.dropoff_window ?? null,
    pickup_days: d.pickup_days ?? [],
    pickup_window: d.pickup_window ?? null,
    buyer_days: d.buyer_days,
    buyer_window: d.buyer_window ?? null,
    cutoff_hours: Number(d.cutoff_hours ?? 0),
  };
}

/** Weekday name of a calendar day YYYY-MM-DD. */
export function weekdayOf(day: string): Weekday {
  const [y, m, d] = day.split('-').map(Number);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

/** The first day a farm can still drop off or be collected: its start is at least cutoff_hours away. */
export function earliestFarmDay(s: WholesaleSchedule, now: Date): string {
  let day = centralDay(now);
  for (let i = 0; i <= HORIZON_DAYS; i++, day = addDays(day, 1)) {
    if (centralMidnight(day).getTime() - now.getTime() >= s.cutoff_hours * 3600 * 1000) return day;
  }
  return day;
}

/** The last day from `days` between `from` and `to`, both included. */
function lastDayBetween(days: Weekday[], from: string, to: string): string | null {
  for (let day = to; day >= from; day = addDays(day, -1)) {
    if (days.includes(weekdayOf(day))) return day;
  }
  return null;
}

export interface OrderPlan {
  buyer_day: string;
  dropoff_day: string;
  /** The pickup day SJCA would collect on, if the farm asks for a pickup; null when no pickup day fits. */
  pickup_day: string | null;
}

function planFor(s: WholesaleSchedule, now: Date, buyerDay: string): OrderPlan | null {
  if (!s.buyer_days.includes(weekdayOf(buyerDay))) return null;
  const first = earliestFarmDay(s, now);
  const dropoff = lastDayBetween(s.dropoff_days, first, buyerDay);
  const pickup = lastDayBetween(s.pickup_days, first, buyerDay);
  // The farm needs a way in: a drop-off day, or else a pickup day.
  if (!dropoff && !pickup) return null;
  return { buyer_day: buyerDay, dropoff_day: dropoff ?? pickup!, pickup_day: pickup };
}

/** The next buyer days that still work, soonest first. */
export function nextBuyerDays(s: WholesaleSchedule, now: Date, count = 3): OrderPlan[] {
  const out: OrderPlan[] = [];
  let day = centralDay(now);
  for (let i = 0; i <= HORIZON_DAYS && out.length < count; i++, day = addDays(day, 1)) {
    const p = planFor(s, now, day);
    if (p) out.push(p);
  }
  return out;
}

/**
 * The days for a new order. With `wanted` (YYYY-MM-DD) it must be a buyer day
 * that still works; otherwise the soonest one that works.
 */
export function planOrder(s: WholesaleSchedule, now: Date, wanted?: string | null):
  | { ok: true; plan: OrderPlan }
  | { ok: false; error: 'not_a_buyer_day' | 'too_soon' | 'no_days'; message: string; options: string[] } {
  const options = nextBuyerDays(s, now).map((p) => p.buyer_day);
  if (!wanted) {
    const first = nextBuyerDays(s, now, 1)[0];
    if (first) return { ok: true, plan: first };
    return { ok: false, error: 'no_days', message: 'No delivery day is open in the next four weeks. SJCA staff need to set the days.', options };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(wanted)) {
    return { ok: false, error: 'not_a_buyer_day', message: 'Give the day as YYYY-MM-DD.', options };
  }
  if (!s.buyer_days.includes(weekdayOf(wanted))) {
    return { ok: false, error: 'not_a_buyer_day', message: `Orders go out on ${listDays(s.buyer_days)} only.`, options };
  }
  const plan = planFor(s, now, wanted);
  if (!plan) {
    return { ok: false, error: 'too_soon', message: `${wanted} is too soon for the farm to get the order to Little Farm Stop.`, options };
  }
  return { ok: true, plan };
}

/** The instant a day's window starts, for Square's scheduled time. Defaults to noon when no window is set. */
export function dayStart(day: string, window: string | null): Date {
  const m = window?.match(/^\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  let hour = 12;
  let minute = 0;
  if (m) {
    hour = Number(m[1]);
    minute = Number(m[2] ?? 0);
    const ap = m[3]?.toLowerCase();
    if (ap === 'pm' && hour !== 12) hour += 12;
    if (ap === 'am' && hour === 12) hour = 0;
  }
  return new Date(centralMidnight(day).getTime() + (hour * 60 + minute) * 60 * 1000);
}

export function listDays(days: Weekday[]): string {
  const names = WEEKDAYS.filter((d) => days.includes(d)).map((d) => d[0].toUpperCase() + d.slice(1));
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

export function validateSchedule(s: WholesaleSchedule): string[] {
  const problems: string[] = [];
  if (!s.buyer_days.length) problems.push('pick at least one delivery day');
  if (!s.dropoff_days.length && !s.pickup_days.length) problems.push('pick at least one drop-off or pickup day');
  if (!(s.cutoff_hours >= 0 && s.cutoff_hours <= 168)) problems.push('the order cutoff must be 0 to 168 hours');
  return problems;
}
