import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { calendarDateIn, isCalendarDate, startOfDayIn } from '../../src/domain/calendarDate.ts';
import { balanceEffects } from '../../src/domain/models.ts';
import { dateRange, daysOf, monthContaining, monthPeriod } from '../../src/domain/period.ts';
import { budgetSummary, recordSummary } from '../../src/domain/summary.ts';
import { validAmount, validBudget, validName, validNote } from '../../src/domain/validation.ts';

const expense = (id: string, categoryId: string, amount: number) =>
  ({ type: 'expense', id, date: '2026-07-01', amount, note: '', categoryId, propertyId: 'P' }) as const;

describe('日付', () => {
  test('実在しない日付や形の違う文字列は日付でないこと', () => {
    assert.equal(isCalendarDate('2026-02-28'), true);
    assert.equal(isCalendarDate('2028-02-29'), true);
    for (const value of ['2026-02-29', '2026-13-01', '2026-1-01', '20260101', '']) {
      assert.equal(isCalendarDate(value), false, value);
    }
  });

  test('東京の0時は、UTC の前日15時であること（アプリが記録の日付として保存する時刻）', () => {
    assert.equal(startOfDayIn('2026-07-01', 'Asia/Tokyo').toISOString(), '2026-06-30T15:00:00.000Z');
    assert.equal(startOfDayIn('2026-01-01', 'UTC').toISOString(), '2026-01-01T00:00:00.000Z');
  });

  test('夏時間のあるタイムゾーンでも、その日の0時になること', () => {
    // ニューヨークは 2026-03-08 に夏時間が始まる（-5時間 → -4時間）
    assert.equal(startOfDayIn('2026-03-08', 'America/New_York').toISOString(), '2026-03-08T05:00:00.000Z');
    assert.equal(startOfDayIn('2026-03-09', 'America/New_York').toISOString(), '2026-03-09T04:00:00.000Z');
  });

  test('0時ちょうどに夏時間が始まる日は、前日にならずにその日の最初の時刻（1時）になること', () => {
    // サンティアゴは 2026-09-06 の0時に夏時間が始まる（-4時間 → -3時間。0時台が無い）
    const start = startOfDayIn('2026-09-06', 'America/Santiago');
    assert.equal(start.toISOString(), '2026-09-06T04:00:00.000Z');
    assert.equal(calendarDateIn(start, 'America/Santiago'), '2026-09-06');
    assert.equal(calendarDateIn(new Date(start.getTime() - 1000), 'America/Santiago'), '2026-09-05');
    // 0時ちょうどに夏時間が終わる日（0時に前日の23時へ戻る）は、戻った後の0時
    const end = startOfDayIn('2026-04-05', 'America/Santiago');
    assert.equal(end.toISOString(), '2026-04-05T04:00:00.000Z');
    assert.equal(calendarDateIn(new Date(end.getTime() - 1000), 'America/Santiago'), '2026-04-04');
  });

  test('夏時間が終わって0時が2回来る日は、1回目の0時になること', () => {
    // アンマンは 2021-10-29 の1時（+3時間）に0時（+2時間）へ戻る
    const start = startOfDayIn('2021-10-29', 'Asia/Amman');
    assert.equal(start.toISOString(), '2021-10-28T21:00:00.000Z');
    assert.equal(calendarDateIn(new Date(start.getTime() - 1000), 'Asia/Amman'), '2021-10-28');
  });

  test('UTC から大きくずれたタイムゾーンでも、その日の0時になること', () => {
    assert.equal(startOfDayIn('2026-07-01', 'Pacific/Kiritimati').toISOString(), '2026-06-30T10:00:00.000Z');
    assert.equal(startOfDayIn('2026-07-01', 'Etc/GMT+12').toISOString(), '2026-07-01T12:00:00.000Z');
  });

  test('時刻をタイムゾーンでの日付にすると、保存した日付に戻ること', () => {
    const instant = startOfDayIn('2026-12-31', 'Asia/Tokyo');
    assert.equal(calendarDateIn(instant, 'Asia/Tokyo'), '2026-12-31');
    // integrationテストのシードにある 23:59:59 の記録も同じ日になる
    assert.equal(calendarDateIn(new Date(instant.getTime() + 86_399_000), 'Asia/Tokyo'), '2026-12-31');
  });
});

describe('期間', () => {
  test('暦月は1日から翌月1日までの半開区間であること', () => {
    assert.deepEqual(monthPeriod('calendar', 2026, 12), { start: '2026-12-01', end: '2027-01-01' });
  });

  test('月度は前月16日から当月16日までの半開区間であること（1月度は前年12月16日から）', () => {
    assert.deepEqual(monthPeriod('fiscal', 2026, 7), { start: '2026-06-16', end: '2026-07-16' });
    assert.deepEqual(monthPeriod('fiscal', 2027, 1), { start: '2026-12-16', end: '2027-01-16' });
  });

  test('15日までは当月度、16日からは翌月度に属し、12月16日以降は翌年1月度であること', () => {
    assert.deepEqual(monthContaining('fiscal', '2026-07-15'), { year: 2026, month: 7 });
    assert.deepEqual(monthContaining('fiscal', '2026-07-16'), { year: 2026, month: 8 });
    assert.deepEqual(monthContaining('fiscal', '2026-12-16'), { year: 2027, month: 1 });
    assert.deepEqual(monthContaining('calendar', '2026-12-16'), { year: 2026, month: 12 });
  });

  test('両端を含む日付の範囲は、最後の日の翌日を終わりとする期間になること', () => {
    const period = dateRange('2026-02-01', '2026-02-28');
    assert.deepEqual(period, { start: '2026-02-01', end: '2026-03-01' });
    assert.equal(daysOf(period), 28);
  });
});

describe('残高への寄与と集計', () => {
  test('収入は資産を増やし、支出は減らし、振替は振替元から振替先へ移すこと', () => {
    const common = { date: '2026-07-01', amount: 500, note: '' };
    assert.deepEqual(balanceEffects({ ...common, type: 'income', categoryId: 'C', propertyId: 'P' }), [
      { propertyId: 'P', delta: 500 },
    ]);
    assert.deepEqual(balanceEffects({ ...common, type: 'expense', categoryId: 'C', propertyId: 'P' }), [
      { propertyId: 'P', delta: -500 },
    ]);
    assert.deepEqual(balanceEffects({ ...common, type: 'transfer', fromPropertyId: 'A', toPropertyId: 'B' }), [
      { propertyId: 'A', delta: -500 },
      { propertyId: 'B', delta: 500 },
    ]);
  });

  test('収支の集計に振替を含めないこと', () => {
    const records = [
      { type: 'income', id: '1', date: '2026-07-01', amount: 1000, note: '', categoryId: 'C', propertyId: 'P' },
      expense('2', 'C', 300),
      { type: 'transfer', id: '3', date: '2026-07-01', amount: 9999, note: '', fromPropertyId: 'A', toPropertyId: 'B' },
    ] as const;
    assert.deepEqual(recordSummary(records), { income: 1000, expense: 300, balance: 700 });
  });

  test('予算の集計はカテゴリの並びを保ち、削除済みカテゴリの支出を orphanedExpense にまとめること', () => {
    const food = { id: 'food', name: '食費', budget: 30000 };
    const fun = { id: 'fun', name: '娯楽', budget: 5000 };
    const summary = budgetSummary([food, fun], [expense('1', 'food', 1200), expense('2', 'food', 800), expense('3', 'gone', 400)]);
    assert.deepEqual(summary.categories, [
      { category: food, spent: 2000, remaining: 28000 },
      { category: fun, spent: 0, remaining: 5000 },
    ]);
    assert.equal(summary.orphanedExpense, 400);
  });
});

describe('検証（アプリの値型と同じ条件）', () => {
  test('名前は1〜20文字であること', () => {
    assert.equal(validName('name', 'あ'.repeat(20)), 'あ'.repeat(20));
    assert.throws(() => validName('name', ''), /must not be empty/);
    assert.throws(() => validName('name', 'あ'.repeat(21)), /at most 20/);
  });

  test('メモは100文字以下で、空でもよいこと', () => {
    assert.equal(validNote(''), '');
    assert.throws(() => validNote('a'.repeat(101)), /at most 100/);
  });

  test('金額は1以上の整数、予算は0以上の整数であること', () => {
    assert.equal(validAmount(1), 1);
    assert.throws(() => validAmount(0), /1 or more/);
    assert.throws(() => validAmount(1.5), /1 or more/);
    assert.equal(validBudget(0), 0);
    assert.throws(() => validBudget(-1), /0 or more/);
  });
});
