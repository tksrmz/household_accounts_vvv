import type { CalendarDate } from './calendarDate.ts';

/**
 * ドメインモデル（lib/domain/models/ の移植）。金額はすべて円の整数。
 * 検証は書き込みの入口（validation.ts）で行い、読み取りでは Firestore の形だけを確かめる（data/codec.ts）。
 */

/** 開いているノート。個人のノート（personalNotes/{uid}）か、ペアと共有するノート（sharedNotes/{pairId}）。 */
export type NotebookKind = 'personal' | 'shared';

/** 資産。`balance` は残高（負もありうる）。Firestore のフィールド名は `amount`。 */
export interface Property {
  readonly id: string;
  readonly name: string;
  readonly balance: number;
}

export interface IncomeCategory {
  readonly id: string;
  readonly name: string;
}

/** 支出カテゴリ。支出カテゴリだけが予算を持つ。Firestore のフィールド名は `totalBudget`。 */
export interface ExpenseCategory {
  readonly id: string;
  readonly name: string;
  readonly budget: number;
}

export type CategoryKind = 'income' | 'expense';
export type RecordType = 'income' | 'expense' | 'transfer';

/** これから書く記録の内容（ID を持たない）。lib/domain/models/record_content.dart。 */
export type RecordContent =
  | {
      readonly type: 'income' | 'expense';
      readonly date: CalendarDate;
      readonly amount: number;
      readonly note: string;
      readonly categoryId: string;
      readonly propertyId: string;
    }
  | {
      readonly type: 'transfer';
      readonly date: CalendarDate;
      readonly amount: number;
      readonly note: string;
      readonly fromPropertyId: string;
      readonly toPropertyId: string;
    };

/** 保存済みの記録。 */
export type HouseholdRecord = RecordContent & { readonly id: string };

/** 資産残高への寄与。 */
export interface BalanceEffect {
  readonly propertyId: string;
  readonly delta: number;
}

/**
 * 記録が資産残高に与える増減（`RecordContent.balanceEffects` と同じ）。
 * 収入は資産を増やし、支出は減らし、振替は振替元を減らして振替先を増やす。
 */
export function balanceEffects(record: RecordContent): BalanceEffect[] {
  switch (record.type) {
    case 'income':
      return [{ propertyId: record.propertyId, delta: record.amount }];
    case 'expense':
      return [{ propertyId: record.propertyId, delta: -record.amount }];
    case 'transfer':
      return [
        { propertyId: record.fromPropertyId, delta: -record.amount },
        { propertyId: record.toPropertyId, delta: record.amount },
      ];
  }
}
