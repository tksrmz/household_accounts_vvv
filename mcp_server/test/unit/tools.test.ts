import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';

import type { Client } from '@modelcontextprotocol/client';

import type { NotebookKind } from '../../src/domain/models.ts';
import { NotFound } from '../../src/domain/validation.ts';
import { secondTestApiKey, startServer, testApiKey } from '../client.ts';
import { MemoryStore } from '../memoryStore.ts';

let personal: MemoryStore;
let shared: MemoryStore | undefined;
let server: Awaited<ReturnType<typeof startServer>>;
let client: Client;
const call = (name: string, args: Record<string, unknown> = {}) => server.call(client, name, args);

before(async () => {
  server = await startServer({
    store: async (notebook: NotebookKind) => {
      if (notebook === 'personal') return personal;
      if (shared === undefined) throw new NotFound('the user has no shared notebook (no pair)');
      return shared;
    },
    today: () => '2026-07-20',
  });
  client = await server.connect();
});
after(async () => {
  await client.close();
  await server.close();
});
beforeEach(() => {
  personal = new MemoryStore({
    properties: [
      { id: 'bank', name: '銀行', balance: 100000 },
      { id: 'wallet', name: '財布', balance: 5000 },
    ],
    incomeCategories: [{ id: 'salary', name: '給与' }],
    expenseCategories: [
      { id: 'food', name: '食費', budget: 30000 },
      { id: 'fun', name: '娯楽', budget: 5000 },
    ],
    records: [
      { type: 'income', id: 'r1', date: '2026-06-25', amount: 200000, note: '6月分', categoryId: 'salary', propertyId: 'bank' },
      { type: 'expense', id: 'r2', date: '2026-07-01', amount: 1200, note: 'ランチ', categoryId: 'food', propertyId: 'wallet' },
      { type: 'expense', id: 'r3', date: '2026-07-18', amount: 800, note: '', categoryId: 'gone', propertyId: 'wallet' },
      { type: 'transfer', id: 'r4', date: '2026-07-10', amount: 10000, note: '', fromPropertyId: 'bank', toPropertyId: 'wallet' },
    ],
  });
  shared = undefined;
});

describe('API キー', () => {
  test('キーが無いか違うとき、401 になること', async () => {
    for (const headers of [{}, { authorization: `Bearer ${'x'.repeat(43)}` }]) {
      const res = await fetch(server.url, { method: 'POST', headers });
      assert.equal(res.status, 401);
    }
  });

  test('登録したどのキーでも、X-API-Key ヘッダーでも使えること', async () => {
    const second = await server.connect(secondTestApiKey);
    assert.ok(Array.isArray((await server.call(second, 'list_properties')).properties));
    await second.close();
    const res = await fetch(server.url, {
      method: 'POST',
      headers: { 'x-api-key': testApiKey, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.notEqual(res.status, 401);
  });

  test('/mcp 以外のパスは 404 になること', async () => {
    const res = await fetch(new URL('/', server.url), { headers: { authorization: `Bearer ${testApiKey}` } });
    assert.equal(res.status, 404);
  });
});

describe('ツールの一覧', () => {
  test('読み取りのツールに読み取り専用、削除のツールに破壊的の注釈が付くこと', async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    assert.deepEqual(Object.keys(byName).sort(), [
      'add_record', 'create_category', 'create_property', 'delete_category', 'delete_property',
      'delete_record', 'get_summary', 'list_categories', 'list_properties', 'list_records',
      'update_category', 'update_property',
    ]);
    for (const name of ['list_properties', 'list_categories', 'list_records', 'get_summary']) {
      assert.equal(byName[name]?.annotations?.readOnlyHint, true, name);
    }
    for (const name of ['delete_record', 'delete_property', 'delete_category']) {
      assert.equal(byName[name]?.annotations?.destructiveHint, true, name);
    }
  });
});

describe('読み取り', () => {
  test('資産は名前順に残高と合計が返り、カテゴリは収入と支出に分かれて返ること', async () => {
    const { properties, total } = await call('list_properties');
    assert.deepEqual(properties.map((p: { name: string }) => p.name), ['財布', '銀行']);
    assert.equal(total, 105000);
    const categories = await call('list_categories');
    assert.deepEqual(categories.income, [{ id: 'salary', name: '給与' }]);
    assert.deepEqual(categories.expense.map((c: { budget: number }) => c.budget), [5000, 30000]);
  });

  test('期間を省くと今月の記録が日付順に返り、参照先の名前と収支が付き、削除済みの名前は null になること', async () => {
    const result = await call('list_records');
    assert.deepEqual(result.period, { from: '2026-07-01', to: '2026-07-31' });
    assert.deepEqual(result.records.map((r: { id: string }) => r.id), ['r2', 'r4', 'r3']);
    assert.deepEqual(result.summary, { income: 0, expense: 2000, balance: -2000 });
    const [lunch, transfer, orphan] = result.records;
    assert.deepEqual([lunch.categoryName, lunch.propertyName], ['食費', '財布']);
    assert.deepEqual([transfer.fromPropertyName, transfer.toPropertyName], ['銀行', '財布']);
    assert.equal(orphan.categoryName, null);
  });

  test('期間と種類を指定すると、両端の日を含めてその種類だけが返ること', async () => {
    const result = await call('list_records', { from: '2026-06-25', to: '2026-07-01', type: 'income' });
    assert.deepEqual(result.records.map((r: { id: string }) => r.id), ['r1']);
  });

  test('始まりが終わりより後か、期間が366日を超えるとき、理由が返ること', async () => {
    await assert.rejects(call('list_records', { from: '2026-07-02', to: '2026-07-01' }), /must not be after/);
    await assert.rejects(call('list_records', { from: '2025-01-01', to: '2026-01-02' }), /at most 366 days/);
  });

  test('今月の集計は、収支とカテゴリごとの予算の消化と、削除済みカテゴリの支出を返すこと', async () => {
    const summary = await call('get_summary');
    assert.equal(summary.month, '2026-07');
    assert.deepEqual([summary.income, summary.expense, summary.balance], [0, 2000, -2000]);
    assert.equal(summary.totalBudget, 35000);
    assert.deepEqual(summary.budgets.find((b: { categoryId: string }) => b.categoryId === 'food'), {
      categoryId: 'food', name: '食費', budget: 30000, spent: 1200, remaining: 28800,
    });
    assert.equal(summary.orphanedExpense, 800);
  });

  test('月度で集計すると、今日（7/20）を含む8月度（7/16〜8/15）になること', async () => {
    const summary = await call('get_summary', { mode: 'fiscal' });
    assert.equal(summary.month, '2026-08');
    assert.deepEqual(summary.period, { from: '2026-07-16', to: '2026-08-15' });
    assert.equal(summary.expense, 800);
    const july = await call('get_summary', { mode: 'fiscal', month: '2026-07' });
    assert.deepEqual([july.income, july.expense], [200000, 1200]);
  });
});

describe('記録', () => {
  test('支出をつけると、資産の残高が減り、減った後の残高が返ること', async () => {
    const result = await call('add_record', {
      type: 'expense', amount: 500, categoryId: 'food', propertyId: 'wallet', note: 'コーヒー',
    });
    assert.equal(result.created.date, '2026-07-20');
    assert.deepEqual([result.created.categoryName, result.created.propertyName], ['食費', '財布']);
    assert.deepEqual(result.balances, [{ id: 'wallet', name: '財布', balance: 4500 }]);
  });

  test('振替をつけると、振替元が減り振替先が増えること', async () => {
    const result = await call('add_record', {
      type: 'transfer', amount: 3000, date: '2026-07-19', fromPropertyId: 'bank', toPropertyId: 'wallet',
    });
    assert.deepEqual(
      result.balances.map((p: { id: string; balance: number }) => [p.id, p.balance]).sort(),
      [['bank', 97000], ['wallet', 8000]],
    );
  });

  test('記録入力で拒否する入力は、書き込まずに理由が返ること', async () => {
    const base = { type: 'expense', amount: 500, categoryId: 'food', propertyId: 'wallet' };
    await assert.rejects(call('add_record', { ...base, date: '2026-07-21' }), /future/);
    await assert.rejects(call('add_record', { ...base, date: '1999-12-31' }), /2000-01-01 or later/);
    await assert.rejects(call('add_record', { ...base, amount: 0 }));
    await assert.rejects(call('add_record', { ...base, note: 'a'.repeat(101) }), /at most 100/);
    await assert.rejects(call('add_record', { ...base, categoryId: 'salary' }), /expense category salary not found/);
    await assert.rejects(call('add_record', { ...base, propertyId: 'missing' }), /property missing not found/);
    await assert.rejects(call('add_record', { ...base, toPropertyId: 'bank' }), /cannot be set on a expense/);
    await assert.rejects(
      call('add_record', { type: 'transfer', amount: 1, fromPropertyId: 'bank', toPropertyId: 'bank' }),
      /must be different/,
    );
    await assert.rejects(call('add_record', { type: 'income', amount: 1, propertyId: 'bank' }), /categoryId is required/);
    assert.equal(personal.records.size, 4);
    assert.equal(personal.properties.get('wallet')?.balance, 5000);
  });

  test('記録を消すと、その記録の残高への増減が打ち消されること', async () => {
    const result = await call('delete_record', { type: 'transfer', id: 'r4' });
    assert.equal(result.deleted.amount, 10000);
    assert.equal(personal.properties.get('bank')?.balance, 110000);
    assert.equal(personal.properties.get('wallet')?.balance, -5000);
    await assert.rejects(call('delete_record', { type: 'transfer', id: 'r4' }), /not found/);
  });
});

describe('資産とカテゴリ', () => {
  test('資産を作り、渡したフィールドだけを編集し、消せること', async () => {
    const { created } = await call('create_property', { name: 'クレカ', balance: -3000 });
    const updated = await call('update_property', { id: created.id, name: 'カード' });
    assert.deepEqual(updated, { changed: true, id: created.id, name: 'カード' });
    assert.deepEqual(personal.properties.get(created.id), { id: created.id, name: 'カード', balance: -3000 });
    assert.deepEqual(await call('update_property', { id: created.id }), { changed: false });
    const { deleted } = await call('delete_property', { id: created.id });
    assert.equal(deleted.name, 'カード');
    assert.equal(personal.properties.has(created.id), false);
  });

  test('支出カテゴリは予算付きで作れ、収入カテゴリに予算を付けると理由が返ること', async () => {
    const { created } = await call('create_category', { kind: 'expense', name: '日用品', budget: 8000 });
    assert.deepEqual(personal.expenseCategories.get(created.id), { id: created.id, name: '日用品', budget: 8000 });
    await call('update_category', { kind: 'expense', id: created.id, budget: 10000 });
    assert.equal(personal.expenseCategories.get(created.id)?.budget, 10000);
    await assert.rejects(call('create_category', { kind: 'income', name: '副業', budget: 1 }), /income category/);
    await assert.rejects(call('update_category', { kind: 'income', id: 'salary', budget: 1 }), /income category/);
    await assert.rejects(call('create_category', { kind: 'income', name: '' }), /must not be empty/);
  });

  test('無い資産・カテゴリを編集・削除すると、見つからない理由が返ること', async () => {
    await assert.rejects(call('update_property', { id: 'missing', balance: 1 }), /not found/);
    await assert.rejects(call('delete_property', { id: 'missing' }), /not found/);
    await assert.rejects(call('update_category', { kind: 'expense', id: 'missing', name: 'x' }), /not found/);
    await assert.rejects(call('delete_category', { kind: 'income', id: 'food' }), /not found/);
  });

  test('カテゴリを消しても、それを使っていた記録は残ること', async () => {
    await call('delete_category', { kind: 'expense', id: 'food' });
    const { records } = await call('list_records');
    assert.equal(records.find((r: { id: string }) => r.id === 'r2').categoryName, null);
  });
});

describe('共有ノート', () => {
  test('ペアが無いとき、共有ノートを指定すると理由が返ること', async () => {
    await assert.rejects(call('list_properties', { notebook: 'shared' }), /no shared notebook/);
  });

  test('共有ノートを指定すると、個人のノートではなく共有ノートを読み書きすること', async () => {
    shared = new MemoryStore({ properties: [{ id: 'joint', name: '共通口座', balance: 0 }] });
    await call('create_category', { notebook: 'shared', kind: 'income', name: '入金' });
    const [category] = [...shared.incomeCategories.values()];
    await call('add_record', { notebook: 'shared', type: 'income', amount: 50000, categoryId: category!.id, propertyId: 'joint' });
    assert.equal(shared.properties.get('joint')?.balance, 50000);
    assert.equal(personal.incomeCategories.size, 1);
  });
});
