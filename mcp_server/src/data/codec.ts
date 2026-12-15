import {
  type DocumentReference,
  type FieldValue,
  serverTimestamp,
  Timestamp,
} from 'firebase/firestore/lite';

import { calendarDateIn, startOfDayIn } from '../domain/calendarDate.ts';
import type {
  ExpenseCategory,
  HouseholdRecord,
  IncomeCategory,
  Property,
  RecordContent,
  RecordType,
} from '../domain/models.ts';

/**
 * Firestore のドキュメントとモデルの変換。アプリの DTO と書き込み JSON（lib/data/repositories/*_dto.dart）の移植。
 * 書き込む形は Firestore Rules が受け付ける形（docs/firestore_schema.md）とキーの集合まで一致させる。
 */

type Data = Record<string, unknown>;

/** ドキュメントの形が正しくない。アプリと同じく、読み飛ばさずに失敗にする（集計が黙って欠けないように）。 */
export class MalformedDocument extends Error {
  override name = 'MalformedDocument';
}

export const recordCollection = (type: RecordType): string =>
  ({ income: 'incomes', expense: 'expenses', transfer: 'transfers' })[type];

export const categoryCollection = (kind: 'income' | 'expense'): string =>
  ({ income: 'incomeCategories', expense: 'expenseCategories' })[kind];

// ---- 読み取り ----

export function propertyFromFirestore(id: string, data: Data): Property {
  return { id, name: str(data, 'name', id), balance: int(data, 'amount', id) };
}

export function incomeCategoryFromFirestore(id: string, data: Data): IncomeCategory {
  requireType(data, 'income', id);
  return { id, name: str(data, 'name', id) };
}

export function expenseCategoryFromFirestore(id: string, data: Data): ExpenseCategory {
  requireType(data, 'expense', id);
  return { id, name: str(data, 'name', id), budget: int(data, 'totalBudget', id) };
}

/** 記録。日付は [timeZone] での日付にする（アプリは端末のタイムゾーンの0時で保存する）。 */
export function recordFromFirestore(
  type: RecordType,
  id: string,
  data: Data,
  timeZone: string,
): HouseholdRecord {
  // コレクションだけで種別を決めず、ドキュメント自身の type と突き合わせる（アプリの DTO と同じ）
  requireType(data, type, id);
  const date = data['date'];
  if (!(date instanceof Timestamp)) throw new MalformedDocument(`"date" must be a timestamp: ${id}`);
  const common = {
    id,
    date: calendarDateIn(date.toDate(), timeZone),
    amount: int(data, 'amount', id),
    note: str(data, 'note', id),
  };
  return type === 'transfer'
    ? {
        ...common,
        type,
        fromPropertyId: refId(data, 'fromProperty', id),
        toPropertyId: refId(data, 'toProperty', id),
      }
    : {
        ...common,
        type,
        categoryId: refId(data, 'category', id),
        propertyId: refId(data, 'property', id),
      };
}

function requireType(data: Data, expected: string, id: string): void {
  if (data['type'] !== expected) throw new MalformedDocument(`"type" must be "${expected}": ${id}`);
}

function str(data: Data, field: string, id: string): string {
  const value = data[field];
  if (typeof value !== 'string') throw new MalformedDocument(`"${field}" must be a string: ${id}`);
  return value;
}

function int(data: Data, field: string, id: string): number {
  const value = data[field];
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new MalformedDocument(`"${field}" must be an integer: ${id}`);
  }
  return value;
}

/** `{ref: DocumentReference}` の形の参照から、参照先のドキュメント ID を取り出す。 */
function refId(data: Data, field: string, id: string): string {
  const wrapper = data[field];
  const ref = typeof wrapper === 'object' && wrapper !== null ? (wrapper as Data)['ref'] : undefined;
  if (typeof ref !== 'object' || ref === null || typeof (ref as DocumentReference).id !== 'string') {
    throw new MalformedDocument(`"${field}.ref" must be a reference: ${id}`);
  }
  return (ref as DocumentReference).id;
}

// ---- 書き込み ----

/**
 * 記録を作るときの全フィールド（Rules の7フィールド版）。
 * `createdAt` はサーバー時刻（Rules が `createdAt == request.time` を求める）。廃止した `hasCheckedOut` は書かない。
 */
export function recordCreateData(
  record: RecordContent,
  timeZone: string,
  ref: (collection: string, id: string) => DocumentReference,
): Record<string, unknown | FieldValue> {
  const common = {
    date: Timestamp.fromDate(startOfDayIn(record.date, timeZone)),
    amount: record.amount,
    note: record.note,
    createdAt: serverTimestamp(),
    type: record.type,
  };
  return record.type === 'transfer'
    ? {
        ...common,
        fromProperty: { ref: ref('properties', record.fromPropertyId) },
        toProperty: { ref: ref('properties', record.toPropertyId) },
      }
    : {
        ...common,
        category: { ref: ref(categoryCollection(record.type), record.categoryId) },
        property: { ref: ref('properties', record.propertyId) },
      };
}

export const propertyCreateData = (name: string, balance: number): Data => ({ name, amount: balance });

/** 渡したフィールドだけ（編集していないフィールドを古い値で書き戻さないため）。 */
export const propertyUpdateData = (fields: { name?: string; balance?: number }): Data => ({
  ...(fields.name !== undefined && { name: fields.name }),
  ...(fields.balance !== undefined && { amount: fields.balance }),
});

export const incomeCategoryCreateData = (name: string): Data => ({ name, type: 'income' });

export const expenseCategoryCreateData = (name: string, budget: number): Data => ({
  name,
  type: 'expense',
  totalBudget: budget,
});

/** 渡したフィールドだけ。`type` は書き戻さない。 */
export const categoryUpdateData = (fields: { name?: string; budget?: number }): Data => ({
  ...(fields.name !== undefined && { name: fields.name }),
  ...(fields.budget !== undefined && { totalBudget: fields.budget }),
});
