import { type CalendarDate, calendarDate, partsOf } from './calendarDate.ts';

/**
 * 集計期間。半開区間 `[start, end)`（start の日を含み、end の日を含まない）。
 * アプリの `Period`（lib/domain/models/period.dart）と同じく、日の境目は利用者のタイムゾーンの0時。
 */
export interface Period {
  readonly start: CalendarDate;
  readonly end: CalendarDate;
}

/** 月度が始まる日（lib/domain/models/fiscal_month.dart と同じ）。「N月度」は前月16日〜当月15日。 */
const fiscalStartDay = 16;

/** 期間の種類。暦月（1日〜末日）か、16日始まりの月度か。 */
export type PeriodMode = 'calendar' | 'fiscal';

/** [year] 年 [month] 月の暦月、または月度の期間。 */
export function monthPeriod(mode: PeriodMode, year: number, month: number): Period {
  return mode === 'calendar'
    ? { start: calendarDate(year, month, 1), end: calendarDate(year, month + 1, 1) }
    : {
        start: calendarDate(year, month - 1, fiscalStartDay),
        end: calendarDate(year, month, fiscalStartDay),
      };
}

/** [date] が属する暦月・月度の年月。月度は、16日以降なら翌月度（12月16日以降は翌年1月度）。 */
export function monthContaining(mode: PeriodMode, date: CalendarDate): { year: number; month: number } {
  const { year, month, day } = partsOf(date);
  if (mode === 'calendar' || day < fiscalStartDay) return { year, month };
  const next = partsOf(calendarDate(year, month + 1, 1));
  return { year: next.year, month: next.month };
}

/** [start] から [endInclusive] まで（両端を含む）の期間。 */
export function dateRange(start: CalendarDate, endInclusive: CalendarDate): Period {
  const { year, month, day } = partsOf(endInclusive);
  return { start, end: calendarDate(year, month, day + 1) };
}

/** 期間の日数。 */
export function daysOf(period: Period): number {
  const toUtc = (d: CalendarDate) => {
    const { year, month, day } = partsOf(d);
    return Date.UTC(year, month - 1, day);
  };
  return (toUtc(period.end) - toUtc(period.start)) / 86_400_000;
}
