import type { ExpenseCategory, HouseholdRecord } from './models.ts';

/** 期間中の収入・支出の合計（lib/domain/models/record_summary.dart）。振替は収支に影響しないので含めない。 */
export function recordSummary(records: readonly HouseholdRecord[]) {
  let income = 0;
  let expense = 0;
  for (const record of records) {
    if (record.type === 'income') income += record.amount;
    if (record.type === 'expense') expense += record.amount;
  }
  return { income, expense, balance: income - expense };
}

/**
 * 支出カテゴリごとの予算の消化状況（lib/domain/models/budget_summary.dart）。
 *
 * カテゴリの並びを保ち、支出の無いカテゴリも支出額0で含む。削除されたカテゴリを参照する支出は捨てずに
 * `orphanedExpense` にまとめる（捨てると期間中の支出が実際より少なく見えるため）。
 */
export function budgetSummary(
  categories: readonly ExpenseCategory[],
  records: readonly HouseholdRecord[],
) {
  const spentByCategory = new Map<string, number>();
  for (const record of records) {
    if (record.type === 'expense') {
      spentByCategory.set(record.categoryId, (spentByCategory.get(record.categoryId) ?? 0) + record.amount);
    }
  }
  const ids = new Set(categories.map((c) => c.id));
  let orphanedExpense = 0;
  for (const [id, spent] of spentByCategory) {
    if (!ids.has(id)) orphanedExpense += spent;
  }
  return {
    categories: categories.map((category) => {
      const spent = spentByCategory.get(category.id) ?? 0;
      return { category, spent, remaining: category.budget - spent };
    }),
    orphanedExpense,
  };
}
