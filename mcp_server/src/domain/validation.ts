/**
 * 書き込む値の検証。アプリの値型（lib/domain/models/ の `isValid`）と同じ条件にする。
 * Firestore Rules も同じ制約を課すが、Claude に理由を返すため、書き込む前にここで確かめる。
 * 文字数は Dart の `String.length` と同じ UTF-16 の長さで数える（JavaScript の `length` と同じ）。
 */

/** ツールの入力の誤り。理由を Claude に返す。 */
export class InvalidInput extends Error {
  override name = 'InvalidInput';
}

/** 指定した ID の資産・カテゴリ・記録が無い。理由を Claude に返す。 */
export class NotFound extends Error {
  override name = 'NotFound';
}

/** 名前（資産・カテゴリ）の上限。`PropertyName` / `CategoryName` の `maxLength`。 */
export const nameMaxLength = 20;
/** メモの上限。`RecordNote` の `maxLength`。 */
export const noteMaxLength = 100;

/** 資産・カテゴリの名前。1〜20文字。アプリと同じく、前後の空白は取り除かない。 */
export function validName(field: string, value: string): string {
  if (value.length === 0) throw new InvalidInput(`${field} must not be empty`);
  if (value.length > nameMaxLength) {
    throw new InvalidInput(`${field} must be at most ${nameMaxLength} characters`);
  }
  return value;
}

/** 記録のメモ。100文字以下（空でもよい）。 */
export function validNote(value: string): string {
  if (value.length > noteMaxLength) {
    throw new InvalidInput(`note must be at most ${noteMaxLength} characters`);
  }
  return value;
}

/** 記録の金額。1以上の整数（`Amount`）。 */
export function validAmount(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new InvalidInput('amount must be an integer of 1 or more');
  }
  return value;
}

/** 支出カテゴリの予算。0以上の整数（`Budget`）。 */
export function validBudget(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new InvalidInput('budget must be an integer of 0 or more');
  }
  return value;
}

/** 資産の残高。整数（負もよい）。 */
export function validBalance(value: number): number {
  if (!Number.isSafeInteger(value)) throw new InvalidInput('balance must be an integer');
  return value;
}
