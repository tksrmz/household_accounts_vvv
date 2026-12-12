import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { initializeApp } from 'firebase-admin/app';
import { DocumentReference, getFirestore, Timestamp } from 'firebase-admin/firestore';

import { loadConfig } from '../../src/config.ts';
import { FirebaseSession } from '../../src/data/session.ts';
import { startServer, testApiKey } from '../client.ts';

/**
 * Firestore Emulator・Auth Emulator に対する結合テスト。
 * Firestore Rules（firebase/firestore.rules）に拒否されずに読み書きでき、アプリと同じ形で保存されることを確かめる。
 *
 * cd firebase && firebase emulators:exec --only auth,firestore --project demo-household-accounts "npm --prefix ../mcp_server run test:emulator"
 */

const projectId = process.env['GCLOUD_PROJECT'] ?? 'demo-household-accounts';
const uid = 'mcp-test-user';
const pairId = 'mcp-test-pair';
const config = loadConfig({
  ...process.env,
  API_KEY: testApiKey,
  FIREBASE_UID: uid,
  FIREBASE_PROJECT_ID: projectId,
  FIREBASE_WEB_API_KEY: 'fake-api-key',
  TIME_ZONE: 'Asia/Tokyo',
});
assert.ok(config.firestoreEmulatorHost && config.authEmulatorHost, 'run with the emulators');

const admin = getFirestore(initializeApp({ projectId }, 'test-admin'));
const session = new FirebaseSession(config);
let server: Awaited<ReturnType<typeof startServer>>;
const today = '2026-07-20';

before(async () => {
  await fetch(`http://${config.firestoreEmulatorHost}/emulator/v1/projects/${projectId}/databases/(default)/documents`, {
    method: 'DELETE',
  });
  // アプリでは Cloud Functions（onCreateUser）とペアの処理が作るデータ
  await admin.doc(`privateProfiles/${uid}`).set({ sharedNote: { ref: admin.doc(`sharedNotes/${pairId}`) } });
  await admin.doc(`sharedNotes/${pairId}`).set({ owners: [uid, 'partner'] });
  server = await startServer({ store: (notebook) => session.store(notebook), today: () => today });
});
after(() => server.close());

test('資産・カテゴリ・記録の作成と削除がRulesに通り、アプリと同じ形で保存され、残高が増減すること', async () => {
  const client = await server.connect();
  const call = (name: string, args: Record<string, unknown> = {}) => server.call(client, name, args);
  const notePath = `personalNotes/${uid}`;

  const { created: wallet } = await call('create_property', { name: '財布', balance: 5000 });
  const { created: bank } = await call('create_property', { name: '銀行', balance: 100000 });
  const { created: food } = await call('create_category', { kind: 'expense', name: '食費', budget: 30000 });
  const { created: salary } = await call('create_category', { kind: 'income', name: '給与' });
  assert.deepEqual((await admin.doc(`${notePath}/expenseCategories/${food.id}`).get()).data(), {
    name: '食費', type: 'expense', totalBudget: 30000,
  });
  assert.deepEqual((await admin.doc(`${notePath}/properties/${wallet.id}`).get()).data(), { name: '財布', amount: 5000 });

  // 支出: 7フィールドの形で、日付は東京の0時、参照は DocumentReference
  const { created: lunch, balances } = await call('add_record', {
    type: 'expense', amount: 1200, note: 'ランチ', date: '2026-07-01', categoryId: food.id, propertyId: wallet.id,
  });
  assert.deepEqual(balances, [{ id: wallet.id, name: '財布', balance: 3800 }]);
  const data = (await admin.doc(`${notePath}/expenses/${lunch.id}`).get()).data()!;
  assert.deepEqual(Object.keys(data).sort(), ['amount', 'category', 'createdAt', 'date', 'note', 'property', 'type']);
  assert.equal((data['date'] as Timestamp).toDate().toISOString(), '2026-06-30T15:00:00.000Z');
  assert.ok(data['createdAt'] instanceof Timestamp);
  assert.ok(data['category'].ref instanceof DocumentReference);
  assert.equal(data['category'].ref.path, `${notePath}/expenseCategories/${food.id}`);
  assert.equal(data['property'].ref.path, `${notePath}/properties/${wallet.id}`);

  await call('add_record', { type: 'income', amount: 200000, categoryId: salary.id, propertyId: bank.id });
  const { created: transfer } = await call('add_record', {
    type: 'transfer', amount: 10000, fromPropertyId: bank.id, toPropertyId: wallet.id,
  });

  // 読み取り（期間の境目は東京の0時）
  const july = await call('list_records', { from: '2026-07-01', to: today });
  assert.deepEqual(july.records.map((r: { id: string }) => r.id).slice(0, 1), [lunch.id]);
  assert.deepEqual(july.summary, { income: 200000, expense: 1200, balance: 198800 });
  const june = await call('list_records', { from: '2026-06-01', to: '2026-06-30' });
  assert.equal(june.records.length, 0);
  const summary = await call('get_summary', { month: '2026-07' });
  assert.equal(summary.budgets[0].spent, 1200);

  // 更新は渡したフィールドだけ
  await call('update_property', { id: wallet.id, name: 'さいふ' });
  assert.deepEqual((await admin.doc(`${notePath}/properties/${wallet.id}`).get()).data(), { name: 'さいふ', amount: 13800 });
  await call('update_category', { kind: 'expense', id: food.id, budget: 40000 });
  assert.equal((await admin.doc(`${notePath}/expenseCategories/${food.id}`).get()).get('totalBudget'), 40000);

  // 削除は保存されていた内容で残高を打ち消す
  await call('delete_record', { type: 'transfer', id: transfer.id });
  assert.equal((await admin.doc(`${notePath}/properties/${bank.id}`).get()).get('amount'), 300000);
  assert.equal((await admin.doc(`${notePath}/properties/${wallet.id}`).get()).get('amount'), 3800);

  // 資産が消えていても記録は消せる
  await call('delete_property', { id: wallet.id });
  await call('delete_record', { type: 'expense', id: lunch.id });
  assert.equal((await admin.doc(`${notePath}/expenses/${lunch.id}`).get()).exists, false);
  await call('delete_category', { kind: 'expense', id: food.id });
  await client.close();
});

test('共有ノートを指定すると、非公開プロフィールのペアの共有ノートを読み書きすること', async () => {
  const client = await server.connect();
  const call = (name: string, args: Record<string, unknown> = {}) => server.call(client, name, args);

  const { created: joint } = await call('create_property', { notebook: 'shared', name: '共通口座', balance: 0 });
  const { created: rent } = await call('create_category', { notebook: 'shared', kind: 'expense', name: '家賃' });
  await call('add_record', { notebook: 'shared', type: 'expense', amount: 80000, categoryId: rent.id, propertyId: joint.id });
  assert.equal((await admin.doc(`sharedNotes/${pairId}/properties/${joint.id}`).get()).get('amount'), -80000);
  const { properties } = await call('list_properties');
  assert.ok(!properties.some((p: { id: string }) => p.id === joint.id));
  await client.close();
});
