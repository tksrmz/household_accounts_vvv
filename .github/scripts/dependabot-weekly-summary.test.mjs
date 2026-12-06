// dependabot-weekly-summary.mjs の純粋関数の検査。実行: node --test ".github/scripts/*.test.mjs"
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { markerFor } from "./dependabot-triage.mjs";
import {
  ecosystemLabel,
  formatJst,
  inWindow,
  isAutoMerge,
  isFailedRun,
  itemCount,
  issueTitle,
  neutralize,
  openPrStatus,
  parseVersionChanges,
  renderIssue,
  triageReason,
  trimBody,
  weekWindow,
} from "./dependabot-weekly-summary.mjs";

test("月曜08:37 JSTに実行したとき、前の月曜0時から当日0時(JST)までの7日間が対象期間であること", () => {
  const w = weekWindow(new Date("2026-12-06T23:37:00Z")); // 2026-12-07(月) 08:37 JST
  assert.deepEqual(w, {
    since: "2026-11-29T15:00:00.000Z",
    until: "2026-12-06T15:00:00.000Z",
    label: "2026-11-30〜2026-12-06",
  });
  assert.equal(issueTitle(w), "Dependabotの週次サマリ 2026-11-30〜2026-12-06");
});

test("scheduleの起動が遅れて同じJSTの日のうちに実行されたとき、対象期間が変わらないこと", () => {
  assert.deepEqual(weekWindow(new Date("2026-12-07T14:59:00Z")), weekWindow(new Date("2026-12-06T15:00:00Z")));
});

test("対象期間は始まりを含み、終わりを含まないこと", () => {
  const w = weekWindow(new Date("2026-12-06T23:37:00Z"));
  assert.equal(inWindow("2026-11-29T15:00:00Z", w), true);
  assert.equal(inWindow("2026-12-06T14:59:59Z", w), true);
  assert.equal(inWindow("2026-12-06T15:00:00Z", w), false);
  assert.equal(inWindow(null, w), false);
});

test("日時はJSTの月日と時刻で表示されること", () => {
  assert.equal(formatJst("2026-12-04T02:02:29Z"), "12/04 11:02");
});

test("ブランチ名から、自動マージの対象のエコシステムとgithub-actionsを見分けること", () => {
  assert.equal(ecosystemLabel("dependabot/pub/go_router-18.1.4"), "pub");
  assert.equal(ecosystemLabel("dependabot/npm_and_yarn/firebase/functions/vitest-5.1.2"), "npm (firebase/functions)");
  assert.equal(ecosystemLabel("dependabot/github_actions/github-actions-abc"), "github-actions");
});

test("単体のPRはタイトルから、グループのPRは本文から更新前後のバージョンを読むこと", () => {
  assert.deepEqual(parseVersionChanges("chore: bump vitest from 4.1.10 to 5.1.2 in /firebase/functions", ""), [
    { name: "vitest", from: "4.1.10", to: "5.1.2" },
  ]);
  const body = "Bumps the pub-minor-and-patch group.\nUpdates `build_runner` from 2.15.1 to 2.17.1\n- [Release notes](x)\n\nUpdates `freezed` from 4.0.1 to 4.0.3\n";
  assert.deepEqual(parseVersionChanges("chore: bump the pub-minor-and-patch group across 1 directory with 2 updates", body), [
    { name: "build_runner", from: "2.15.1", to: "2.17.1" },
    { name: "freezed", from: "4.0.1", to: "4.0.3" },
  ]);
});

test("自動マージの判定のコメントから、確かめたことの節より前の理由だけを取り出すこと", () => {
  const body = "CIが失敗している。原因は依存解決。\n\n### 確かめたこと\n\n- `build_runner` 2.15.1 → 2.17.1\n\n---\n_書きました_\n<!-- x -->";
  assert.equal(triageReason(body), "CIが失敗している。原因は依存解決。");
});

const pubPr = (overrides) => ({
  headRefName: "dependabot/pub/pub-minor-and-patch-3aedf92d9e",
  headRefOid: "0becaa7",
  comments: [],
  statusCheckRollup: [],
  ...overrides,
});

test("今の頭のコミットに判定済みの印があるPRは、人の対応待ちと分類されること(#73の形)", () => {
  const pr = pubPr({ comments: [{ body: "bot" }, { body: `CIが失敗している\n${markerFor("0becaa7")}` }] });
  assert.equal(openPrStatus(pr).status, "needs_human");
});

test("古いコミットにだけ判定済みの印があり、CIが走っているPRは、CIの完了待ちと分類されること", () => {
  const pr = pubPr({
    comments: [{ body: markerFor("old") }],
    statusCheckRollup: [{ __typename: "CheckRun", workflowName: "PR CI", name: "test", status: "IN_PROGRESS", conclusion: null }],
  });
  assert.equal(openPrStatus(pr).status, "ci_pending");
});

test("CIが終わって判定の印が無いPRは、まだ判定されていないと分類されること", () => {
  const pr = pubPr({
    statusCheckRollup: [{ __typename: "CheckRun", workflowName: "PR CI", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
  });
  assert.equal(openPrStatus(pr).status, "not_judged");
});

test("github-actionsのPRは、自動マージの対象外と分類されること", () => {
  assert.equal(openPrStatus(pubPr({ headRefName: "dependabot/github_actions/x" })).status, "manual");
});

test("失敗・タイムアウト・起動失敗の実行を失敗とし、キャンセルと成功は失敗としないこと", () => {
  assert.deepEqual(
    ["failure", "timed_out", "startup_failure", "cancelled", "success", "skipped"].map((conclusion) => isFailedRun({ conclusion })),
    [true, true, true, false, false, false],
  );
});

test("github-actionsがマージしたものを自動、人がマージしたものを手動とすること", () => {
  assert.equal(isAutoMerge("github-actions"), true);
  assert.equal(isAutoMerge("tksrmz"), false);
  assert.equal(isAutoMerge(null), false);
});

test("Claudeの文のURL・メンション・他リポジトリへの参照を、リンクや通知にならない形にすること", () => {
  assert.equal(
    neutralize(" Thanks @octocat, fixes firebase/flutterfire#18546 (https://github.com/x/y/pull/1) and #12 "),
    "Thanks @​octocat, fixes firebase/flutterfire#​18546 ((リンク省略) and #12",
  );
});

test("Dependabotの本文から、コマンドの説明とHTMLのタグを除いて切り詰めること", () => {
  const body = "Updates `a` from 1 to 2\n<details>\n<summary>Release notes</summary>\n<li>Don&#39;t fail &quot;x&quot; by <code>@​u</code><!-- raw HTML omitted --></li>\n\n<details>\n<summary>Dependabot commands and options</summary>\n...";
  assert.equal(trimBody(body), "Updates `a` from 1 to 2\nRelease notes\nDon't fail \"x\" by @​u");
  assert.equal(trimBody("x".repeat(20), 10), `${"x".repeat(10)}\n…(以下略)`);
});

const data = {
  window: { since: "2026-11-29T15:00:00.000Z", until: "2026-12-06T15:00:00.000Z", label: "2026-11-30〜2026-12-06" },
  merged: [{
    number: 75, title: "chore: bump vitest from 4.1.10 to 5.1.2 in /firebase/functions", url: "https://github.com/o/r/pull/75",
    mergedAt: "2026-12-01T00:14:50Z", mergedBy: "github-actions", auto: true, ecosystem: "npm (firebase/functions)",
    dependencies: [{ name: "vitest", from: "4.1.10", to: "5.1.2" }],
  }],
  closed: [],
  open: [{
    number: 73, title: "chore: bump the pub-minor-and-patch group", url: "https://github.com/o/r/pull/73",
    createdAt: "2026-11-30T00:25:56Z", status: "needs_human", statusLabel: "判定済み・人の対応待ち",
    dependencies: [{ name: "build_runner", from: "2.15.1", to: "2.17.1" }], reasonUrl: "https://github.com/o/r/pull/73#issuecomment-1",
  }],
  failedRuns: [{ id: 47248475243, url: "https://github.com/o/r/actions/runs/47248475243", event: "schedule",
    createdAt: "2026-12-04T02:02:29Z", conclusion: "failure", failedSteps: ["judge / Judge with Claude"] }],
};

test("Issueの本文に、マージされた更新・開いたままのPR・ワークフローの失敗と、Claudeの文が載ること", () => {
  const body = renderIssue(data, {
    overview: "vitestがメジャー更新された。",
    prs: [{ number: 75, summary: "Vitest 5。" }, { number: 73, summary: "依存解決の失敗。人の判断待ち。" }],
    runs: [{ id: 47248475243, summary: "Claudeの呼び出しが失敗した。" }],
  });
  assert.equal(itemCount(data), 3);
  for (const expected of [
    "対象期間: 2026-11-30〜2026-12-06(JST)",
    "## 概要\n\nvitestがメジャー更新された。",
    "### [#75](https://github.com/o/r/pull/75) chore: bump vitest from 4.1.10 to 5.1.2 in /firebase/functions",
    "- マージ: 12/01 09:14(自動)・npm (firebase/functions)",
    "- `vitest` 4.1.10 → 5.1.2",
    "- 要点: Vitest 5。",
    "### マージされずに閉じられたPR(0件)\n\n- 無かった",
    "  - 状態: 判定済み・人の対応待ち(11/30 09:25に作られた・[判定のコメント](https://github.com/o/r/pull/73#issuecomment-1))",
    "  - 見立て: 依存解決の失敗。人の判断待ち。",
    "- [12/04 11:02・schedule](https://github.com/o/r/actions/runs/47248475243): failure。失敗したところ: judge / Judge with Claude\n  - 見立て: Claudeの呼び出しが失敗した。",
  ]) {
    assert.ok(body.includes(expected), `本文に含まれない: ${expected}\n---\n${body}`);
  }
});

test("要約のジョブが失敗したとき、要約が無いことを警告し、決まった処理で書く部分は載ること", () => {
  const body = renderIssue(data, null);
  assert.ok(body.includes("> [!WARNING]"));
  assert.ok(body.includes("- `vitest` 4.1.10 → 5.1.2"));
  assert.ok(!body.includes("- 要点:"));
});
