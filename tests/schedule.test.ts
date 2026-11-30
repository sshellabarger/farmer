// Standard days (Nov 2026): farms Tuesday and Thursday, buyers Wednesday and Friday.
import { describe, it, expect } from 'vitest';
import { dayStart, earliestFarmDay, nextBuyerDays, planOrder, validateSchedule, weekdayOf, type WholesaleSchedule } from '../src/services/schedule.js';

const s: WholesaleSchedule = {
  dropoff_days: ['tuesday', 'thursday'], dropoff_window: null,
  pickup_days: ['tuesday', 'thursday'], pickup_window: null,
  buyer_days: ['wednesday', 'friday'], buyer_window: null,
  cutoff_hours: 24,
};
// Sunday Nov 29, 7:30 PM Central.
const now = new Date('2026-11-30T01:30:00Z');

describe('standard days', () => {
  it('reads weekdays of calendar days', () => {
    expect(weekdayOf('2026-11-29')).toBe('sunday');
    expect(weekdayOf('2026-12-02')).toBe('wednesday');
  });

  it('keeps the cutoff before the farm day starts', () => {
    expect(earliestFarmDay(s, now)).toBe('2026-12-01');
    expect(earliestFarmDay({ ...s, cutoff_hours: 48 }, now)).toBe('2026-12-02');
  });

  it('pairs each buyer day with the last farm day before it', () => {
    expect(nextBuyerDays(s, now)).toEqual([
      { buyer_day: '2026-12-02', dropoff_day: '2026-12-01', pickup_day: '2026-12-01' },
      { buyer_day: '2026-12-04', dropoff_day: '2026-12-03', pickup_day: '2026-12-03' },
      { buyer_day: '2026-12-09', dropoff_day: '2026-12-08', pickup_day: '2026-12-08' },
    ]);
  });

  it('skips a buyer day the farm can no longer make', () => {
    const r = planOrder({ ...s, cutoff_hours: 48 }, now);
    expect(r).toMatchObject({ ok: true, plan: { buyer_day: '2026-12-04', dropoff_day: '2026-12-03' } });
    expect(planOrder({ ...s, cutoff_hours: 48 }, now, '2026-12-02')).toMatchObject({ ok: false, error: 'too_soon', options: ['2026-12-04', '2026-12-09', '2026-12-11'] });
  });

  it('refuses a day that is not a buyer day', () => {
    expect(planOrder(s, now, '2026-12-01')).toMatchObject({ ok: false, error: 'not_a_buyer_day', message: 'Orders go out on Wednesday and Friday only.' });
    expect(planOrder(s, now, '2026-12-11')).toMatchObject({ ok: true, plan: { buyer_day: '2026-12-11', dropoff_day: '2026-12-10' } });
  });

  it('uses pickup days when there are no drop-off days', () => {
    expect(planOrder({ ...s, dropoff_days: [] }, now)).toMatchObject({ ok: true, plan: { buyer_day: '2026-12-02', dropoff_day: '2026-12-01', pickup_day: '2026-12-01' } });
  });

  it('starts the day at the window, in Central time', () => {
    expect(dayStart('2026-12-02', '9am-1pm').toISOString()).toBe('2026-12-02T15:00:00.000Z');
    expect(dayStart('2026-12-02', '1:30 pm').toISOString()).toBe('2026-12-02T19:30:00.000Z');
    expect(dayStart('2026-12-02', null).toISOString()).toBe('2026-12-02T18:00:00.000Z');
  });

  it('checks a schedule before saving', () => {
    expect(validateSchedule(s)).toEqual([]);
    expect(validateSchedule({ ...s, buyer_days: [], dropoff_days: [], pickup_days: [] })).toHaveLength(2);
  });
});
