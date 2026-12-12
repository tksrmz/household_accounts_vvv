/**
 * 時刻を持たない暦の日付（記録の日付・今日・期間の端）。`YYYY-MM-DD` の文字列で表す。辞書順が日付順になる。
 *
 * アプリは記録の日付を端末のタイムゾーンの0時（`DateUtils.dateOnly`）で保存する。サーバーの時計は UTC なので、
 * 利用者のタイムゾーン（環境変数 `TIME_ZONE`）で日付と時刻を変換する。
 */
export type CalendarDate = string;

const isoPattern = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `YYYY-MM-DD` の形式で、実在する日付か。 */
export function isCalendarDate(value: string): boolean {
  const match = isoPattern.exec(value);
  if (match === null) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/** 年・月・日から `YYYY-MM-DD` を作る。月や日のはみ出しは繰り上げる（13月は翌年1月）。 */
export function calendarDate(year: number, month: number, day: number): CalendarDate {
  const date = new Date(Date.UTC(year, month - 1, day));
  const pad = (n: number, width: number) => String(n).padStart(width, '0');
  return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1, 2)}-${pad(date.getUTCDate(), 2)}`;
}

/** `YYYY-MM-DD` の年・月・日。 */
export function partsOf(date: CalendarDate): { year: number; month: number; day: number } {
  const [year, month, day] = date.split('-').map(Number);
  return { year: year ?? 0, month: month ?? 0, day: day ?? 0 };
}

/** [instant] の、[timeZone]（IANA のタイムゾーン名）での日付。 */
export function calendarDateIn(instant: Date, timeZone: string): CalendarDate {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** [instant] での、[timeZone] の UTC からのずれ（ミリ秒。東京なら +9時間）。 */
function offsetAt(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/**
 * [date] の、[timeZone] での0時の時刻。アプリが記録の日付として保存する時刻と同じ。
 *
 * 夏時間の切り替えでずれが変わる日に備えて、0時のずれと、求めた時刻のずれの2通りで合わせ、その日に入る早いほうをとる。
 * 0時ちょうどに夏時間が始まる地域（0時が無く1時から始まる日）では、切り替わった時刻がその日の最初の時刻になる。
 */
export function startOfDayIn(date: CalendarDate, timeZone: string): Date {
  const { year, month, day } = partsOf(date);
  const utcMidnight = Date.UTC(year, month - 1, day);
  const first = utcMidnight - offsetAt(new Date(utcMidnight), timeZone);
  const second = utcMidnight - offsetAt(new Date(first), timeZone);
  const candidates = [first, second]
    .filter((t) => calendarDateIn(new Date(t), timeZone) === date)
    .sort((a, b) => a - b);
  return new Date(candidates[0] ?? first);
}
