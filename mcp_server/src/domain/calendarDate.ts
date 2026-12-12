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

/**
 * [date] の、[timeZone] での一日の始まり（その日になる最初の時刻）。アプリが記録の日付として保存する0時と同じ。
 *
 * UTC からのずれを推定して合わせると、夏時間の切り替えが0時にある日（0時が無い日・0時が2回ある日）を取り違える。
 * 現地の日付は時刻とともに減らないので、その日になる最初の秒を二分探索で求める。
 * 探す範囲は、UTC の同じ日付の0時から前後に、世界のタイムゾーンのずれ（-12時間〜+14時間）より広くとる。
 */
export function startOfDayIn(date: CalendarDate, timeZone: string): Date {
  const { year, month, day } = partsOf(date);
  const utcMidnight = Date.UTC(year, month - 1, day);
  // lo は必ず前日、hi は必ずその日以降
  let lo = utcMidnight - 15 * 3_600_000;
  let hi = utcMidnight + 13 * 3_600_000;
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
    if (calendarDateIn(new Date(mid), timeZone) < date) lo = mid;
    else hi = mid;
  }
  return new Date(hi);
}
