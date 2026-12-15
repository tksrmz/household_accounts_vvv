import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  type DocumentReference,
  type Firestore,
  FirestoreError,
  getDocs,
  increment,
  orderBy,
  query,
  runTransaction,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore/lite';

import { startOfDayIn } from '../domain/calendarDate.ts';
import {
  balanceEffects,
  type CategoryKind,
  type HouseholdRecord,
  type RecordContent,
  type RecordType,
} from '../domain/models.ts';
import type { Period } from '../domain/period.ts';
import { NotFound } from '../domain/validation.ts';
import type { HouseholdStore } from '../store.ts';
import {
  categoryCollection,
  categoryUpdateData,
  expenseCategoryCreateData,
  expenseCategoryFromFirestore,
  incomeCategoryCreateData,
  incomeCategoryFromFirestore,
  propertyCreateData,
  propertyFromFirestore,
  propertyUpdateData,
  recordCollection,
  recordCreateData,
  recordFromFirestore,
} from './codec.ts';

const recordTypes = ['income', 'expense', 'transfer'] as const;

/**
 * 1つのノート（`personalNotes/{uid}` か `sharedNotes/{pairId}`）を読み書きする。
 * アプリの Firestore 実装（lib/data/repositories/）と同じ書き方にする。
 */
export class FirestoreHouseholdStore implements HouseholdStore {
  readonly #db: Firestore;
  readonly #notebookPath: string;
  readonly #timeZone: string;

  constructor(db: Firestore, notebookPath: string, timeZone: string) {
    this.#db = db;
    this.#notebookPath = notebookPath;
    this.#timeZone = timeZone;
  }

  #collection(name: string) {
    return collection(this.#db, `${this.#notebookPath}/${name}`);
  }

  #doc(name: string, id: string): DocumentReference {
    return doc(this.#collection(name), id);
  }

  async listProperties() {
    // 名前順はアプリ（orderBy('name')）と同じ
    const snapshot = await getDocs(query(this.#collection('properties'), orderBy('name')));
    return snapshot.docs.map((d) => propertyFromFirestore(d.id, d.data()));
  }

  async listIncomeCategories() {
    const snapshot = await getDocs(query(this.#collection('incomeCategories'), orderBy('name')));
    return snapshot.docs.map((d) => incomeCategoryFromFirestore(d.id, d.data()));
  }

  async listExpenseCategories() {
    const snapshot = await getDocs(query(this.#collection('expenseCategories'), orderBy('name')));
    return snapshot.docs.map((d) => expenseCategoryFromFirestore(d.id, d.data()));
  }

  async listRecords(period: Period) {
    const start = Timestamp.fromDate(startOfDayIn(period.start, this.#timeZone));
    const end = Timestamp.fromDate(startOfDayIn(period.end, this.#timeZone));
    const lists = await Promise.all(
      recordTypes.map(async (type) => {
        const snapshot = await getDocs(
          query(
            this.#collection(recordCollection(type)),
            where('date', '>=', start),
            where('date', '<', end),
          ),
        );
        return snapshot.docs.map((d) => recordFromFirestore(type, d.id, d.data(), this.#timeZone));
      }),
    );
    return lists.flat().sort((a, b) => a.date.localeCompare(b.date));
  }

  /**
   * WriteBatch で書く（読み取りを伴わないので、トランザクションと同じく原子的になる）。
   * 存在しない資産への update はバッチ全体を失敗させるので、資産が無ければ記録も作られない。
   */
  async addRecord(content: RecordContent) {
    const ref = doc(this.#collection(recordCollection(content.type)));
    const batch = writeBatch(this.#db);
    batch.set(ref, recordCreateData(content, this.#timeZone, (c, id) => this.#doc(c, id)));
    for (const effect of balanceEffects(content)) {
      batch.update(this.#doc('properties', effect.propertyId), { amount: increment(effect.delta) });
    }
    await notFoundAs(batch.commit(), 'property');
    return ref.id;
  }

  /**
   * runTransaction で、保存されている記録を読み直してから打ち消す。打ち消す金額は読み直した値を正とする。
   * トランザクションでは読み取りを書き込みより先に済ませる必要があるので、資産の有無も先に読む。
   */
  async deleteRecord(type: RecordType, id: string) {
    const recordRef = this.#doc(recordCollection(type), id);
    return runTransaction(this.#db, async (tx): Promise<HouseholdRecord | undefined> => {
      const snapshot = await tx.get(recordRef);
      const data = snapshot.data();
      if (data === undefined) return undefined;
      const record = recordFromFirestore(type, id, data, this.#timeZone);
      const increments: { ref: DocumentReference; delta: number }[] = [];
      for (const effect of balanceEffects(record)) {
        const propertyRef = this.#doc('properties', effect.propertyId);
        // 資産が既に消されていれば、その打ち消しはできない。記録が消せずに残るほうが害が大きいので飛ばす
        if ((await tx.get(propertyRef)).exists()) {
          increments.push({ ref: propertyRef, delta: -effect.delta });
        }
      }
      for (const { ref, delta } of increments) tx.update(ref, { amount: increment(delta) });
      tx.delete(recordRef);
      return record;
    });
  }

  async addProperty(name: string, balance: number) {
    return (await addDoc(this.#collection('properties'), propertyCreateData(name, balance))).id;
  }

  async updateProperty(id: string, fields: { name?: string; balance?: number }) {
    await notFoundAs(updateDoc(this.#doc('properties', id), propertyUpdateData(fields)), 'property');
  }

  async deleteProperty(id: string) {
    await deleteDoc(this.#doc('properties', id));
  }

  async addIncomeCategory(name: string) {
    return (await addDoc(this.#collection('incomeCategories'), incomeCategoryCreateData(name))).id;
  }

  async addExpenseCategory(name: string, budget: number) {
    return (await addDoc(this.#collection('expenseCategories'), expenseCategoryCreateData(name, budget))).id;
  }

  async updateCategory(kind: CategoryKind, id: string, fields: { name?: string; budget?: number }) {
    await notFoundAs(
      updateDoc(this.#doc(categoryCollection(kind), id), categoryUpdateData(fields)),
      `${kind} category`,
    );
  }

  async deleteCategory(kind: CategoryKind, id: string) {
    await deleteDoc(this.#doc(categoryCollection(kind), id));
  }
}

/** 更新先のドキュメントが無いときの Firestore のエラーを、理由を Claude に返せる `NotFound` にする。 */
async function notFoundAs<T>(promise: Promise<T>, what: string): Promise<T> {
  try {
    return await promise;
  } catch (e) {
    if (e instanceof FirestoreError && e.code === 'not-found') throw new NotFound(`${what} not found`);
    throw e;
  }
}
