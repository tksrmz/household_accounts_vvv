import {
  balanceEffects,
  type CategoryKind,
  type ExpenseCategory,
  type HouseholdRecord,
  type IncomeCategory,
  type Property,
  type RecordContent,
  type RecordType,
} from '../src/domain/models.ts';
import type { Period } from '../src/domain/period.ts';
import { NotFound } from '../src/domain/validation.ts';
import type { HouseholdStore } from '../src/store.ts';

const byName = <T extends { name: string }>(items: Iterable<T>) =>
  [...items].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/** テスト用のメモリ上の1つのノート。Firestore 実装と同じ契約（原子性・削除時の打ち消し）を持つ。 */
export class MemoryStore implements HouseholdStore {
  readonly properties = new Map<string, Property>();
  readonly incomeCategories = new Map<string, IncomeCategory>();
  readonly expenseCategories = new Map<string, ExpenseCategory>();
  readonly records = new Map<string, HouseholdRecord>();
  #seq = 0;

  constructor(init: {
    properties?: Property[];
    incomeCategories?: IncomeCategory[];
    expenseCategories?: ExpenseCategory[];
    records?: HouseholdRecord[];
  } = {}) {
    for (const p of init.properties ?? []) this.properties.set(p.id, p);
    for (const c of init.incomeCategories ?? []) this.incomeCategories.set(c.id, c);
    for (const c of init.expenseCategories ?? []) this.expenseCategories.set(c.id, c);
    for (const r of init.records ?? []) this.records.set(`${r.type}/${r.id}`, r);
  }

  #newId(prefix: string) {
    return `${prefix}-${++this.#seq}`;
  }

  async listProperties() {
    return byName(this.properties.values());
  }

  async listIncomeCategories() {
    return byName(this.incomeCategories.values());
  }

  async listExpenseCategories() {
    return byName(this.expenseCategories.values());
  }

  async listRecords(period: Period) {
    return [...this.records.values()]
      .filter((r) => r.date >= period.start && r.date < period.end)
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  async addRecord(content: RecordContent) {
    const effects = balanceEffects(content);
    // 資産が無ければ何も書かない（バッチ全体が失敗するのと同じ）
    if (effects.some((e) => !this.properties.has(e.propertyId))) throw new NotFound('property not found');
    const id = this.#newId(content.type);
    this.records.set(`${content.type}/${id}`, { ...content, id });
    this.#apply(effects, 1);
    return id;
  }

  async deleteRecord(type: RecordType, id: string) {
    const record = this.records.get(`${type}/${id}`);
    if (record === undefined) return undefined;
    this.#apply(balanceEffects(record).filter((e) => this.properties.has(e.propertyId)), -1);
    this.records.delete(`${type}/${id}`);
    return record;
  }

  #apply(effects: { propertyId: string; delta: number }[], sign: 1 | -1) {
    for (const { propertyId, delta } of effects) {
      const p = this.properties.get(propertyId)!;
      this.properties.set(propertyId, { ...p, balance: p.balance + sign * delta });
    }
  }

  async addProperty(name: string, balance: number) {
    const id = this.#newId('property');
    this.properties.set(id, { id, name, balance });
    return id;
  }

  async updateProperty(id: string, fields: { name?: string; balance?: number }) {
    const p = this.properties.get(id);
    if (p === undefined) throw new NotFound('property not found');
    this.properties.set(id, { ...p, ...fields });
  }

  async deleteProperty(id: string) {
    this.properties.delete(id);
  }

  async addIncomeCategory(name: string) {
    const id = this.#newId('income-category');
    this.incomeCategories.set(id, { id, name });
    return id;
  }

  async addExpenseCategory(name: string, budget: number) {
    const id = this.#newId('expense-category');
    this.expenseCategories.set(id, { id, name, budget });
    return id;
  }

  async updateCategory(kind: CategoryKind, id: string, fields: { name?: string; budget?: number }) {
    if (kind === 'income') {
      const c = this.incomeCategories.get(id);
      if (c === undefined) throw new NotFound('income category not found');
      this.incomeCategories.set(id, { ...c, ...(fields.name !== undefined && { name: fields.name }) });
    } else {
      const c = this.expenseCategories.get(id);
      if (c === undefined) throw new NotFound('expense category not found');
      this.expenseCategories.set(id, { ...c, ...fields });
    }
  }

  async deleteCategory(kind: CategoryKind, id: string) {
    (kind === 'income' ? this.incomeCategories : this.expenseCategories).delete(id);
  }
}
