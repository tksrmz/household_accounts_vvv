import type {
  CategoryKind,
  ExpenseCategory,
  HouseholdRecord,
  IncomeCategory,
  Property,
  RecordContent,
  RecordType,
} from './domain/models.ts';
import type { Period } from './domain/period.ts';

/**
 * 1つのノートのデータの読み書き。ツールはこれだけを使い、テストではメモリ上の実装に差し替える。
 * アプリの Repository（lib/data/repositories/）に当たり、書き込みの原子性も同じにする。
 */
export interface HouseholdStore {
  /** 資産。名前順。 */
  listProperties(): Promise<Property[]>;
  /** 収入カテゴリ。名前順。 */
  listIncomeCategories(): Promise<IncomeCategory[]>;
  /** 支出カテゴリ。名前順。 */
  listExpenseCategories(): Promise<ExpenseCategory[]>;
  /** [period] の収入・支出・振替の記録。日付の昇順（同じ日の中の順は決めない）。 */
  listRecords(period: Period): Promise<HouseholdRecord[]>;

  /**
   * 記録を作り、資産残高を同じ書き込み単位で増減させる（`RecordRepository.add`）。作った記録の ID を返す。
   * 増減させる資産が無ければ何も書かずに失敗する。
   */
  addRecord(content: RecordContent): Promise<string>;
  /**
   * 記録を消し、保存されていた内容で資産残高の増減を打ち消す（`RecordRepository.delete`）。
   * 消した記録を返す。記録が無ければ何もせず `undefined`。打ち消す資産が既に無ければ、その資産は飛ばす。
   */
  deleteRecord(type: RecordType, id: string): Promise<HouseholdRecord | undefined>;

  addProperty(name: string, balance: number): Promise<string>;
  /** 渡したフィールドだけを書く。資産が無ければ `NotFound`。 */
  updateProperty(id: string, fields: { name?: string; balance?: number }): Promise<void>;
  /** 参照している記録があっても消す（アプリと同じく削除ガードを持たない）。 */
  deleteProperty(id: string): Promise<void>;

  addIncomeCategory(name: string): Promise<string>;
  addExpenseCategory(name: string, budget: number): Promise<string>;
  /** 渡したフィールドだけを書く。予算は支出カテゴリだけ。カテゴリが無ければ `NotFound`。 */
  updateCategory(kind: CategoryKind, id: string, fields: { name?: string; budget?: number }): Promise<void>;
  /** 参照している記録があっても消す。 */
  deleteCategory(kind: CategoryKind, id: string): Promise<void>;
}
