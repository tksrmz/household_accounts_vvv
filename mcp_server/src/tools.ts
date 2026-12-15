import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { type CalendarDate, calendarDateIn, isCalendarDate, partsOf } from './domain/calendarDate.ts';
import type {
  CategoryKind,
  ExpenseCategory,
  HouseholdRecord,
  IncomeCategory,
  NotebookKind,
  Property,
  RecordContent,
  RecordType,
} from './domain/models.ts';
import { dateRange, daysOf, monthContaining, monthPeriod, type Period } from './domain/period.ts';
import { budgetSummary, recordSummary } from './domain/summary.ts';
import {
  InvalidInput,
  NotFound,
  nameMaxLength,
  noteMaxLength,
  validAmount,
  validBalance,
  validBudget,
  validName,
  validNote,
} from './domain/validation.ts';
import type { HouseholdStore } from './store.ts';

export interface ToolDeps {
  /** [notebook] を読み書きするストア。共有ノートを開けない（ペアが無い）ときは `NotFound`。 */
  store: (notebook: NotebookKind) => Promise<HouseholdStore>;
  /** 「今日」（利用者のタイムゾーンでの日付）。 */
  today: () => CalendarDate;
}

export const todayIn = (timeZone: string) => () => calendarDateIn(new Date(), timeZone);

/** 記録の日付の下限。アプリの日付の選択肢（`minSelectableDate`）と同じ。 */
const minRecordDate = '2000-01-01';
/** list_records で一度に読む期間の上限（日数）。読み取りの件数を抑えるため。 */
export const maxRangeDays = 366;

// ---- 入力の型 ----

const date = z
  .string()
  .refine(isCalendarDate, 'must be a valid date in YYYY-MM-DD')
  .describe('YYYY-MM-DD');
const yearMonth = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'must be YYYY-MM')
  .describe('YYYY-MM');
const id = z.string().min(1).max(200);
const notebook = z
  .enum(['personal', 'shared'])
  .optional()
  .describe('"personal" (default) or "shared" (the notebook shared with the user\'s pair)');
const recordType = z.enum(['income', 'expense', 'transfer']);
const categoryKind = z.enum(['income', 'expense']);
const yen = z.number().int();

// ---- 出力の形 ----

/** 記録に、参照している資産・カテゴリの名前を付ける。削除済みなら名前は null。 */
function recordView(
  record: HouseholdRecord,
  names: { properties: Map<string, string>; categories: Map<string, string> },
) {
  const name = (map: Map<string, string>, key: string) => map.get(key) ?? null;
  return record.type === 'transfer'
    ? {
        ...record,
        fromPropertyName: name(names.properties, record.fromPropertyId),
        toPropertyName: name(names.properties, record.toPropertyId),
      }
    : {
        ...record,
        categoryName: name(names.categories, `${record.type}/${record.categoryId}`),
        propertyName: name(names.properties, record.propertyId),
      };
}

/** 資産とカテゴリの ID から名前への対応。カテゴリの ID は種別ごとなので `種別/ID` で引く。 */
async function namesOf(store: HouseholdStore) {
  const [properties, incomes, expenses] = await Promise.all([
    store.listProperties(),
    store.listIncomeCategories(),
    store.listExpenseCategories(),
  ]);
  return {
    properties: new Map(properties.map((p) => [p.id, p.name])),
    categories: new Map([
      ...incomes.map((c) => [`income/${c.id}`, c.name] as const),
      ...expenses.map((c) => [`expense/${c.id}`, c.name] as const),
    ]),
  };
}

/** 半開区間の期間を、両端を含む形（end は最後の日）で返す。 */
function periodView(period: Period) {
  const { year, month, day } = partsOf(period.end);
  const last = new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
  return { from: period.start, to: last };
}

const deletedHelp =
  'A null name means the referenced property/category was deleted (the app shows it as 「削除済み」).';

// ---- サーバー ----

/** MCP サーバーを作る。リクエストごとに作る（ステートレス）。 */
export function createServer(deps: ToolDeps): McpServer {
  const server = new McpServer(
    { name: 'household-accounts', version: '0.1.0' },
    {
      instructions:
        'Household Accounts (家計簿) is the user\'s household budget app. Amounts are integers in yen. ' +
        'Every tool works on one notebook: "personal" (default) or "shared" (shared with the user\'s ' +
        'pair; use it when the user talks about the household / shared budget). A record is income or ' +
        'expense (with a category and a property, i.e. an asset account such as a bank or wallet) or a ' +
        'transfer between two properties. Adding or deleting a record changes property balances. Get ids ' +
        'with list_categories / list_properties before add_record. Dates are YYYY-MM-DD in the user\'s ' +
        'time zone and cannot be in the future. Before any delete_* tool, tell the user what will be ' +
        'deleted and get their confirmation.',
    },
  );

  /** ツールの本体を包む。入力の誤りや見つからない ID は、理由を Claude に返す。 */
  const run =
    <A>(name: string, body: (args: A) => Promise<unknown>) =>
    async (args: A) => {
      try {
        const result = await body(args);
        console.log(JSON.stringify({ tool: name, ok: true }));
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
      } catch (e) {
        const known = e instanceof InvalidInput || e instanceof NotFound;
        // リクエストの中身（名前やメモ）はログに出さない。エラーの種類だけを出す
        console.log(
          JSON.stringify({ tool: name, ok: false, error: known ? e.name : e instanceof Error ? e.name : 'unknown' }),
        );
        if (!known) console.error(e);
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: known ? `${e.name}: ${e.message}` : 'Failed to access Household Accounts. Try again later.',
            },
          ],
        };
      }
    };

  // ---- 読み取り ----

  server.registerTool(
    'list_properties',
    {
      title: '資産の一覧',
      description: 'List properties (asset accounts such as bank accounts, wallets, cards) with ids and current balances.',
      inputSchema: z.object({ notebook }),
      annotations: { readOnlyHint: true },
    },
    run('list_properties', async (args: { notebook?: NotebookKind | undefined }) => {
      const store = await deps.store(args.notebook ?? 'personal');
      const properties = await store.listProperties();
      return { properties, total: properties.reduce((sum, p) => sum + p.balance, 0) };
    }),
  );

  server.registerTool(
    'list_categories',
    {
      title: 'カテゴリの一覧',
      description: 'List income categories and expense categories (with monthly budgets) with ids.',
      inputSchema: z.object({ notebook }),
      annotations: { readOnlyHint: true },
    },
    run('list_categories', async (args: { notebook?: NotebookKind | undefined }) => {
      const store = await deps.store(args.notebook ?? 'personal');
      const [income, expense] = await Promise.all([store.listIncomeCategories(), store.listExpenseCategories()]);
      return { income, expense };
    }),
  );

  server.registerTool(
    'list_records',
    {
      title: '記録の一覧',
      description:
        'List income/expense/transfer records between two dates (both inclusive, at most ' +
        `${maxRangeDays} days), oldest first, with category/property names and income/expense totals. ` +
        `Defaults to the current calendar month. ${deletedHelp}`,
      inputSchema: z.object({
        notebook,
        from: date.optional().describe('YYYY-MM-DD, inclusive. Default: the first day of this month'),
        to: date.optional().describe('YYYY-MM-DD, inclusive. Default: the last day of this month'),
        type: recordType.optional().describe('Only this type. Default: all types'),
      }),
      annotations: { readOnlyHint: true },
    },
    run(
      'list_records',
      async (args: {
        notebook?: NotebookKind | undefined;
        from?: string | undefined;
        to?: string | undefined;
        type?: RecordType | undefined;
      }) => {
        const thisMonth = periodView(monthPeriod('calendar', ...yearMonthOf(deps.today())));
        const period = dateRange(args.from ?? thisMonth.from, args.to ?? thisMonth.to);
        const days = daysOf(period);
        if (days < 1) throw new InvalidInput('from must not be after to');
        if (days > maxRangeDays) throw new InvalidInput(`the range must be at most ${maxRangeDays} days`);
        const store = await deps.store(args.notebook ?? 'personal');
        const [all, names] = await Promise.all([store.listRecords(period), namesOf(store)]);
        const records = args.type === undefined ? all : all.filter((r) => r.type === args.type);
        return {
          period: periodView(period),
          summary: recordSummary(records),
          records: records.map((r) => recordView(r, names)),
        };
      },
    ),
  );

  server.registerTool(
    'get_summary',
    {
      title: '月の収支と予算',
      description:
        'Summarize one month: total income, expense and balance, and spending against each expense ' +
        'category\'s budget. mode "calendar" (default) is the 1st to the end of the month; "fiscal" is ' +
        'the app\'s 月度 (from the 16th of the previous month to the 15th). orphanedExpense is spending ' +
        'in deleted categories.',
      inputSchema: z.object({
        notebook,
        month: yearMonth.optional().describe('YYYY-MM. Default: the month (or 月度) containing today'),
        mode: z.enum(['calendar', 'fiscal']).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    run(
      'get_summary',
      async (args: {
        notebook?: NotebookKind | undefined;
        month?: string | undefined;
        mode?: 'calendar' | 'fiscal' | undefined;
      }) => {
        const mode = args.mode ?? 'calendar';
        const { year, month } =
          args.month === undefined ? monthContaining(mode, deps.today()) : partsOf(`${args.month}-01`);
        const period = monthPeriod(mode, year, month);
        const store = await deps.store(args.notebook ?? 'personal');
        const [records, categories] = await Promise.all([store.listRecords(period), store.listExpenseCategories()]);
        const budgets = budgetSummary(categories, records);
        return {
          month: `${year}-${String(month).padStart(2, '0')}`,
          mode,
          period: periodView(period),
          ...recordSummary(records),
          totalBudget: categories.reduce((sum, c) => sum + c.budget, 0),
          budgets: budgets.categories.map(({ category, spent, remaining }) => ({
            categoryId: category.id,
            name: category.name,
            budget: category.budget,
            spent,
            remaining,
          })),
          orphanedExpense: budgets.orphanedExpense,
        };
      },
    ),
  );

  // ---- 記録 ----

  server.registerTool(
    'add_record',
    {
      title: '記録をつける',
      description:
        'Add an income, expense or transfer record. income/expense need categoryId (of that kind) and ' +
        'propertyId; transfer needs fromPropertyId and toPropertyId (different). The property balances ' +
        'change at the same time (income adds, expense subtracts, transfer moves). Returns the record and ' +
        'the new balances of the affected properties.',
      inputSchema: z.object({
        notebook,
        type: recordType,
        amount: yen.min(1).describe('Integer yen, 1 or more'),
        date: date.optional().describe(`YYYY-MM-DD, not in the future. Default: today`),
        note: z.string().optional().describe(`Up to ${noteMaxLength} characters. Default: empty`),
        categoryId: id.optional().describe('income/expense only'),
        propertyId: id.optional().describe('income/expense only'),
        fromPropertyId: id.optional().describe('transfer only'),
        toPropertyId: id.optional().describe('transfer only'),
      }),
    },
    run('add_record', async (args: AddRecordArgs) => {
      const store = await deps.store(args.notebook ?? 'personal');
      const [properties, incomes, expenses] = await Promise.all([
        store.listProperties(),
        store.listIncomeCategories(),
        store.listExpenseCategories(),
      ]);
      const content = recordContentOf(args, deps.today(), { properties, incomes, expenses });
      const recordId = await store.addRecord(content);
      const affected = new Set(
        content.type === 'transfer' ? [content.fromPropertyId, content.toPropertyId] : [content.propertyId],
      );
      const after = await store.listProperties();
      return {
        created: recordView({ ...content, id: recordId }, await namesOf(store)),
        balances: after.filter((p) => affected.has(p.id)),
      };
    }),
  );

  server.registerTool(
    'delete_record',
    {
      title: '記録を削除する',
      description:
        'Delete a record by type and id (from list_records) and undo its effect on property balances. ' +
        'This cannot be undone. Confirm with the user first, naming the date, amount and note.',
      inputSchema: z.object({ notebook, type: recordType, id }),
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    run('delete_record', async (args: { notebook?: NotebookKind | undefined; type: RecordType; id: string }) => {
      const store = await deps.store(args.notebook ?? 'personal');
      const deleted = await store.deleteRecord(args.type, args.id);
      if (deleted === undefined) throw new NotFound(`${args.type} record ${args.id} not found`);
      return { deleted: recordView(deleted, await namesOf(store)) };
    }),
  );

  // ---- 資産 ----

  server.registerTool(
    'create_property',
    {
      title: '資産を作る',
      description: 'Create a property (asset account) with an initial balance.',
      inputSchema: z.object({
        notebook,
        name: z.string().describe(`1 to ${nameMaxLength} characters`),
        balance: yen.optional().describe('Integer yen, may be negative. Default 0'),
      }),
    },
    run(
      'create_property',
      async (args: { notebook?: NotebookKind | undefined; name: string; balance?: number | undefined }) => {
        const name = validName('name', args.name);
        const balance = validBalance(args.balance ?? 0);
        const store = await deps.store(args.notebook ?? 'personal');
        return { created: { id: await store.addProperty(name, balance), name, balance } };
      },
    ),
  );

  server.registerTool(
    'update_property',
    {
      title: '資産を編集する',
      description:
        'Rename a property and/or overwrite its balance (to match the real account). Only the given ' +
        'fields change. To move money between properties, use add_record with type "transfer" instead.',
      inputSchema: z.object({
        notebook,
        id,
        name: z.string().optional().describe(`1 to ${nameMaxLength} characters`),
        balance: yen.optional().describe('Integer yen, may be negative'),
      }),
    },
    run(
      'update_property',
      async (args: {
        notebook?: NotebookKind | undefined;
        id: string;
        name?: string | undefined;
        balance?: number | undefined;
      }) => {
        const fields = {
          ...(args.name !== undefined && { name: validName('name', args.name) }),
          ...(args.balance !== undefined && { balance: validBalance(args.balance) }),
        };
        // 何も変えないなら書かない（アプリのエディタと同じ）
        if (Object.keys(fields).length === 0) return { changed: false };
        const store = await deps.store(args.notebook ?? 'personal');
        await store.updateProperty(args.id, fields);
        return { changed: true, id: args.id, ...fields };
      },
    ),
  );

  server.registerTool(
    'delete_property',
    {
      title: '資産を削除する',
      description:
        'Delete a property. Records that use it are kept and show it as 「削除済み」; their amounts are ' +
        'not moved anywhere. This cannot be undone. Confirm with the user first.',
      inputSchema: z.object({ notebook, id }),
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    run('delete_property', async (args: { notebook?: NotebookKind | undefined; id: string }) => {
      const store = await deps.store(args.notebook ?? 'personal');
      const property = (await store.listProperties()).find((p) => p.id === args.id);
      if (property === undefined) throw new NotFound(`property ${args.id} not found`);
      await store.deleteProperty(args.id);
      return { deleted: property };
    }),
  );

  // ---- カテゴリ ----

  server.registerTool(
    'create_category',
    {
      title: 'カテゴリを作る',
      description: 'Create an income or expense category. Only expense categories have a budget.',
      inputSchema: z.object({
        notebook,
        kind: categoryKind,
        name: z.string().describe(`1 to ${nameMaxLength} characters`),
        budget: yen.min(0).optional().describe('expense only. Integer yen per month, 0 or more. Default 0'),
      }),
    },
    run(
      'create_category',
      async (args: {
        notebook?: NotebookKind | undefined;
        kind: CategoryKind;
        name: string;
        budget?: number | undefined;
      }) => {
        const name = validName('name', args.name);
        if (args.kind === 'income' && args.budget !== undefined) {
          throw new InvalidInput('budget cannot be set on an income category');
        }
        const store = await deps.store(args.notebook ?? 'personal');
        if (args.kind === 'income') {
          return { created: { kind: args.kind, id: await store.addIncomeCategory(name), name } };
        }
        const budget = validBudget(args.budget ?? 0);
        return { created: { kind: args.kind, id: await store.addExpenseCategory(name, budget), name, budget } };
      },
    ),
  );

  server.registerTool(
    'update_category',
    {
      title: 'カテゴリを編集する',
      description: 'Rename a category and/or change an expense category\'s budget. Only the given fields change.',
      inputSchema: z.object({
        notebook,
        kind: categoryKind,
        id,
        name: z.string().optional().describe(`1 to ${nameMaxLength} characters`),
        budget: yen.min(0).optional().describe('expense only. Integer yen per month, 0 or more'),
      }),
    },
    run(
      'update_category',
      async (args: {
        notebook?: NotebookKind | undefined;
        kind: CategoryKind;
        id: string;
        name?: string | undefined;
        budget?: number | undefined;
      }) => {
        if (args.kind === 'income' && args.budget !== undefined) {
          throw new InvalidInput('budget cannot be set on an income category');
        }
        const fields = {
          ...(args.name !== undefined && { name: validName('name', args.name) }),
          ...(args.budget !== undefined && { budget: validBudget(args.budget) }),
        };
        if (Object.keys(fields).length === 0) return { changed: false };
        const store = await deps.store(args.notebook ?? 'personal');
        await store.updateCategory(args.kind, args.id, fields);
        return { changed: true, kind: args.kind, id: args.id, ...fields };
      },
    ),
  );

  server.registerTool(
    'delete_category',
    {
      title: 'カテゴリを削除する',
      description:
        'Delete a category. Records that use it are kept and show it as 「削除済み」. This cannot be ' +
        'undone. Confirm with the user first.',
      inputSchema: z.object({ notebook, kind: categoryKind, id }),
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    run(
      'delete_category',
      async (args: { notebook?: NotebookKind | undefined; kind: CategoryKind; id: string }) => {
        const store = await deps.store(args.notebook ?? 'personal');
        const categories: readonly (IncomeCategory | ExpenseCategory)[] =
          args.kind === 'income' ? await store.listIncomeCategories() : await store.listExpenseCategories();
        const category = categories.find((c) => c.id === args.id);
        if (category === undefined) throw new NotFound(`${args.kind} category ${args.id} not found`);
        await store.deleteCategory(args.kind, args.id);
        return { deleted: { kind: args.kind, ...category } };
      },
    ),
  );

  return server;
}

// ---- 記録の入力 ----

const yearMonthOf = (date: CalendarDate): [number, number] => {
  const { year, month } = partsOf(date);
  return [year, month];
};

export interface AddRecordArgs {
  notebook?: NotebookKind | undefined;
  type: RecordType;
  amount: number;
  date?: string | undefined;
  note?: string | undefined;
  categoryId?: string | undefined;
  propertyId?: string | undefined;
  fromPropertyId?: string | undefined;
  toPropertyId?: string | undefined;
}

/**
 * 入力を検証して記録の内容にする。アプリの記録入力（RecordEntryViewModel.submit）と同じことを確かめる:
 * 未来の日付でないこと、金額とメモ、振替元と振替先が違うこと、選んだカテゴリと資産があること。
 */
export function recordContentOf(
  args: AddRecordArgs,
  today: CalendarDate,
  existing: {
    properties: readonly Property[];
    incomes: readonly IncomeCategory[];
    expenses: readonly ExpenseCategory[];
  },
): RecordContent {
  const date = args.date ?? today;
  if (date > today) throw new InvalidInput(`date must not be in the future (today is ${today})`);
  if (date < minRecordDate) throw new InvalidInput(`date must be ${minRecordDate} or later`);
  const amount = validAmount(args.amount);
  const note = validNote(args.note ?? '');

  const property = (field: string, value: string | undefined): string => {
    if (value === undefined) throw new InvalidInput(`${field} is required for a ${args.type} record`);
    if (!existing.properties.some((p) => p.id === value)) throw new NotFound(`property ${value} not found`);
    return value;
  };
  const notAllowed = (fields: Record<string, unknown>) => {
    const given = Object.entries(fields).filter(([, v]) => v !== undefined).map(([k]) => k);
    if (given.length > 0) throw new InvalidInput(`${given.join(', ')} cannot be set on a ${args.type} record`);
  };

  if (args.type === 'transfer') {
    notAllowed({ categoryId: args.categoryId, propertyId: args.propertyId });
    const fromPropertyId = property('fromPropertyId', args.fromPropertyId);
    const toPropertyId = property('toPropertyId', args.toPropertyId);
    if (fromPropertyId === toPropertyId) {
      throw new InvalidInput('fromPropertyId and toPropertyId must be different');
    }
    return { type: args.type, date, amount, note, fromPropertyId, toPropertyId };
  }
  notAllowed({ fromPropertyId: args.fromPropertyId, toPropertyId: args.toPropertyId });
  const categoryId = args.categoryId;
  if (categoryId === undefined) throw new InvalidInput(`categoryId is required for a ${args.type} record`);
  const categories = args.type === 'income' ? existing.incomes : existing.expenses;
  if (!categories.some((c) => c.id === categoryId)) {
    throw new NotFound(`${args.type} category ${categoryId} not found`);
  }
  const propertyId = property('propertyId', args.propertyId);
  return { type: args.type, date, amount, note, categoryId, propertyId };
}
