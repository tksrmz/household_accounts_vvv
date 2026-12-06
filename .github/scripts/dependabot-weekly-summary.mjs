// dependabot-weekly-summary.yml の決まった処理(材料集めと、Issueの作成)。
//
// dependabot-triage.yml はDependabotのPRを人に知らせずにマージするので、週に1回、
// 何が入ったか、何が入らなかったか、自動マージのワークフローが失敗していないかをIssueにまとめる。
// Issueのアサイン先(リポジトリの所有者)に通知が届く。
//
// 要約(変更の要点・残った理由の見立て)はClaudeが読み取り専用のジョブで書き、
// PRの番号・バージョン・状態・リンクはこのスクリプトが決まった処理で書く。
// Claudeが読む材料にはPRの本文(上流のリリースノート)が入るので、Claudeの文は
// neutralizeで、メンションと外部へのリンクを無害にしてから載せる。
//
//   node dependabot-weekly-summary.mjs collect   期間の材料を集め、GITHUB_OUTPUTのdataとcountに書く
//   node dependabot-weekly-summary.mjs publish   環境変数DATAとSUMMARYを受け取り、Issueを作る
//
// 純粋関数はdependabot-weekly-summary.test.mjsで検査する(node --test ".github/scripts/*.test.mjs")。
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  ciStateOf,
  ecosystemOf,
  lockedVersion,
  markerFor,
  parseUpdatedDependencies,
} from "./dependabot-triage.mjs";

export const label = {
  name: "dependabot-weekly-summary",
  color: "0366d6",
  description: "Dependabotの週次サマリ(dependabot-weekly-summary.yml が作る)",
};

const dayMs = 24 * 60 * 60 * 1000;
const jstOffsetMs = 9 * 60 * 60 * 1000;

// 対象期間は、実行した日のJSTの0時までの7日間(半開区間 [since, until))。scheduleの起動が
// 遅れても、週ごとの期間が重ならず、すき間もできないように、実行の時刻ではなく日付で区切る。
export function weekWindow(now) {
  const jstMidnight = Math.floor((now.getTime() + jstOffsetMs) / dayMs) * dayMs - jstOffsetMs;
  const until = new Date(jstMidnight);
  const since = new Date(jstMidnight - 7 * dayMs);
  const lastDay = new Date(jstMidnight - dayMs);
  return {
    since: since.toISOString(),
    until: until.toISOString(),
    label: `${jstDate(since)}〜${jstDate(lastDay)}`,
  };
}

const jstDate = (date) => new Date(date.getTime() + jstOffsetMs).toISOString().slice(0, 10);

export function inWindow(iso, window) {
  if (!iso) return false;
  const t = Date.parse(iso);
  return t >= Date.parse(window.since) && t < Date.parse(window.until);
}

// "12/04 11:02" のようなJSTの日時
export function formatJst(iso) {
  const s = new Date(Date.parse(iso) + jstOffsetMs).toISOString();
  return `${s.slice(5, 7)}/${s.slice(8, 10)} ${s.slice(11, 16)}`;
}

export function ecosystemLabel(branch) {
  const eco = ecosystemOf(branch);
  if (eco) return eco.ecosystem;
  if (branch.startsWith("dependabot/github_actions/")) return "github-actions";
  return "不明";
}

// Dependabotが書く定型の文から、更新する依存と更新前後のバージョンを読む。単体のPRはタイトル
// (bump x from a to b)、グループのPRは本文(Updates `x` from a to b)にある。
// ロックファイルが読めないもの(閉じたPR・github-actions)のバージョンはここから取る。
export function parseVersionChanges(title, body) {
  const changes = new Map();
  for (const m of (body ?? "").matchAll(/^Updates `([^`]+)` from (\S+) to (\S+)$/gm)) {
    changes.set(m[1], { from: m[2], to: m[3] });
  }
  const single = /\bbump (\S+) from (\S+) to (\S+?)(?:\s|$)/.exec(title);
  if (single && !changes.has(single[1])) changes.set(single[1], { from: single[2], to: single[3] });
  return [...changes].map(([name, v]) => ({ name, ...v }));
}

// dependabot-triage.yml のコメントから、判定の理由(「### 確かめたこと」より前)を取り出す
export function triageReason(body) {
  return body.split(/^### 確かめたこと$/m)[0].split(/^---$/m)[0].trim();
}

export function triageCommentOf(comments, headSha) {
  return comments.findLast((c) => c.body.includes(markerFor(headSha))) ?? null;
}

// 開いたままのPRが、自動マージのどこで止まっているか。
// 判定済みの印は頭のコミットごとに付くので、今の頭のコミットに印があれば、判定を終えて人を待っている。
export function openPrStatus(pr) {
  const eco = ecosystemOf(pr.headRefName);
  if (!eco) {
    return { status: "manual", statusLabel: "自動マージの対象外(github-actionsは手でマージする)" };
  }
  if (triageCommentOf(pr.comments, pr.headRefOid)) {
    return { status: "needs_human", statusLabel: "判定済み・人の対応待ち" };
  }
  const ci = ciStateOf(pr.statusCheckRollup, eco.requiredWorkflows);
  if (ci.state === "pending") return { status: "ci_pending", statusLabel: "CIの完了待ち" };
  return { status: "not_judged", statusLabel: `CIは終わったが、まだ判定されていない(CI: ${ci.state})` };
}

// 自動マージのワークフローが失敗した実行。cancelledは含めない(同時実行の制御で、待っていた
// 実行が後から来た実行に置き換わるときにも付くため)
const failedConclusions = new Set(["failure", "timed_out", "startup_failure"]);
export const isFailedRun = (run) => failedConclusions.has(run.conclusion);

// github-actions[bot] がマージしたものを自動とする(dependabot-triage.ymlはGITHUB_TOKENでマージする)
export const isAutoMerge = (login) => login === "github-actions" || login === "github-actions[bot]";

// Claudeの文は、上流のリリースノートから取った文を含みうる。Issueに載せたときに、他人への
// メンションや、他のリポジトリのIssue・PRへの相互参照にならないようにする。
export function neutralize(text) {
  return String(text ?? "")
    .replace(/https?:\/\/\S+/g, "(リンク省略)")
    .replace(/@(?=[A-Za-z0-9-])/g, "@​")
    .replace(/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(?=\d)/g, "$1#​")
    .trim();
}

// Dependabotの本文は、リリースノートをHTMLのまま埋め込んでいて、数十KBになることがある。
// Claudeに渡す分を減らすため、どのPRでも同じコマンドの説明を除き、タグを外してから切り詰める
export function trimBody(body, max = 4000) {
  const text = (body ?? "")
    .split("<details>\n<summary>Dependabot commands and options</summary>")[0]
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
  return text.length > max ? `${text.slice(0, max)}\n…(以下略)` : text;
}

export const issueTitle = (window) => `Dependabotの週次サマリ ${window.label}`;

export const itemCount = (data) =>
  data.merged.length + data.closed.length + data.open.length + data.failedRuns.length;

const depLines = (deps) =>
  deps.length ? deps.map((d) => `- \`${d.name}\` ${d.from ?? "?"} → ${d.to ?? "?"}`) : ["- (更新する依存を読めなかった)"];

// Issueの本文。summaryはClaudeの答え({overview, prs: [{number, summary}], runs: [{id, summary}]})で、
// 要約のジョブが失敗したときはnull。番号・バージョン・状態・リンクはdataの値だけを使う。
export function renderIssue(data, summary) {
  const prSummary = new Map((summary?.prs ?? []).map((p) => [p.number, neutralize(p.summary)]));
  const runSummary = new Map((summary?.runs ?? []).map((r) => [String(r.id), neutralize(r.summary)]));
  const lines = [];
  const push = (...l) => lines.push(...l);
  const prHeading = (pr) => `### [#${pr.number}](${pr.url}) ${pr.title}`;
  const summaryLine = (pr, heading) => (prSummary.get(pr.number) ? [`- ${heading}: ${prSummary.get(pr.number)}`] : []);

  push(
    `対象期間: ${data.window.label}(JST)`,
    "",
    `- マージされた: ${data.merged.length}件`,
    `- マージされずに閉じられた: ${data.closed.length}件`,
    `- 開いたまま(この実行の時点): ${data.open.length}件`,
    `- 自動マージのワークフロー(\`dependabot-triage.yml\`)の失敗: ${data.failedRuns.length}件`,
    "",
  );
  if (summary === null) {
    push("> [!WARNING]", "> Claudeによる要約に失敗したため、要点の欄がありません。ワークフローの実行を確かめてください。", "");
  } else if (summary.overview) {
    push("## 概要", "", neutralize(summary.overview), "");
  }

  push(`## マージされた更新(${data.merged.length}件)`, "");
  if (data.merged.length === 0) push("- 無かった", "");
  for (const pr of data.merged) {
    push(
      prHeading(pr),
      "",
      `- マージ: ${formatJst(pr.mergedAt)}(${pr.auto ? "自動" : `手動: ${pr.mergedBy ?? "不明"}`})・${pr.ecosystem}`,
      ...depLines(pr.dependencies),
      ...summaryLine(pr, "要点"),
      "",
    );
  }

  push("## マージされなかった更新", "");
  push(`### マージされずに閉じられたPR(${data.closed.length}件)`, "");
  if (data.closed.length === 0) push("- 無かった", "");
  for (const pr of data.closed) {
    push(
      `- [#${pr.number}](${pr.url}) ${pr.title}(${formatJst(pr.closedAt)}に閉じられた${pr.reasonUrl ? `・[理由のコメント](${pr.reasonUrl})` : ""})`,
      ...depLines(pr.dependencies).map((l) => `  ${l}`),
      ...summaryLine(pr, "理由").map((l) => `  ${l}`),
    );
  }
  if (data.closed.length) push("");
  push(`### 開いたままのPR(${data.open.length}件)`, "");
  if (data.open.length === 0) push("- 無かった", "");
  for (const pr of data.open) {
    push(
      `- [#${pr.number}](${pr.url}) ${pr.title}`,
      `  - 状態: ${pr.statusLabel}(${formatJst(pr.createdAt)}に作られた${pr.reasonUrl ? `・[判定のコメント](${pr.reasonUrl})` : ""})`,
      ...depLines(pr.dependencies).map((l) => `  ${l}`),
      ...summaryLine(pr, "見立て").map((l) => `  ${l}`),
    );
  }
  if (data.open.length) push("");

  push(`## 自動マージのワークフローの失敗(${data.failedRuns.length}件)`, "");
  if (data.failedRuns.length === 0) push("- 無かった", "");
  for (const run of data.failedRuns) {
    const steps = run.failedSteps.length ? run.failedSteps.join("、") : "(失敗したステップを読めなかった)";
    const note = runSummary.get(String(run.id));
    push(`- [${formatJst(run.createdAt)}・${run.event}](${run.url}): ${run.conclusion}。失敗したところ: ${steps}${note ? `\n  - 見立て: ${note}` : ""}`);
  }
  if (data.failedRuns.length) push("");

  push(
    "---",
    "_このIssueは `.github/workflows/dependabot-weekly-summary.yml` が作りました(要点・理由・見立ての文はClaude、それ以外はワークフローが書いています)。_",
  );
  return lines.join("\n");
}

// ---- ここから下はGitHubへの入出力 ----

// PRの一覧は本文(リリースノート)を含むので、execFileSyncの既定の上限(1MB)を超えうる
function gh(args, { input } = {}) {
  return execFileSync("gh", args, { encoding: "utf8", input, maxBuffer: 256 * 1024 * 1024, stdio: ["pipe", "pipe", "inherit"] });
}

const ghJson = (args) => JSON.parse(gh(args));

function readFileAt(repo, path, ref) {
  try {
    return gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${path}?ref=${ref}`]);
  } catch {
    return null;
  }
}

function setOutput(name, value) {
  appendFileSync(process.env.GITHUB_OUTPUT, `${name}<<__EOF__\n${value}\n__EOF__\n`);
}

function summary(line) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  console.log(line);
}

// 更新する依存。バージョンはロックファイルから読めればそれを正とし(Dependabotのタイトル・本文は
// PRを作り直したときに古いまま残ることがある)、読めなければ定型の文から取る
function dependenciesOf(repo, pr, baseRef, headRef) {
  const fromText = parseVersionChanges(pr.title, pr.body);
  const eco = ecosystemOf(pr.headRefName);
  if (!eco || !baseRef || !headRef) return fromText;
  let metadata = [];
  try {
    metadata = parseUpdatedDependencies(ghJson(["api", `repos/${repo}/commits/${pr.headRefOid}`]).commit.message);
  } catch {
    // 頭のコミットが読めなくても、定型の文から名前は取れる
  }
  const names = [...new Set([...metadata.map((d) => d.name), ...fromText.map((d) => d.name)])];
  const lockName = eco.lockfile.split("/").at(-1);
  const baseLock = readFileAt(repo, eco.lockfile, baseRef);
  const headLock = readFileAt(repo, eco.lockfile, headRef);
  return names.map((name) => {
    const text = fromText.find((d) => d.name === name);
    return {
      name,
      from: lockedVersion(lockName, baseLock, name) ?? text?.from ?? null,
      to: lockedVersion(lockName, headLock, name) ?? text?.to ?? null,
    };
  });
}

const prFields = "number,title,url,headRefName,headRefOid,body,createdAt,closedAt,mergedAt,mergedBy,mergeCommit,comments";

function listPrs(repo, state, search) {
  return ghJson([
    "pr", "list", "--repo", repo, "--author", "app/dependabot", "--state", state, "--limit", "100",
    ...(search ? ["--search", search] : []),
    "--json", state === "open" ? `${prFields},statusCheckRollup` : prFields,
  ]);
}

function collect() {
  const repo = process.env.GITHUB_REPOSITORY;
  const defaultBranch = process.env.DEFAULT_BRANCH;
  const window = weekWindow(new Date());
  // 検索は日付の単位なので、期間より広く引いてから時刻で絞る
  const searchSince = window.since.slice(0, 10);

  const merged = listPrs(repo, "merged", `merged:>=${searchSince}`)
    .filter((pr) => inWindow(pr.mergedAt, window))
    .map((pr) => {
      // マージコミットの1つ目の親が、マージする前の既定ブランチ
      let base = null;
      try {
        base = ghJson(["api", `repos/${repo}/commits/${pr.mergeCommit.oid}`]).parents[0].sha;
      } catch {
        // 読めなければ定型の文のバージョンを使う
      }
      return {
        number: pr.number,
        title: pr.title,
        url: pr.url,
        mergedAt: pr.mergedAt,
        mergedBy: pr.mergedBy?.login ?? null,
        auto: isAutoMerge(pr.mergedBy?.login),
        ecosystem: ecosystemLabel(pr.headRefName),
        dependencies: dependenciesOf(repo, pr, base, pr.mergeCommit?.oid),
        body: trimBody(pr.body),
      };
    });

  const closed = listPrs(repo, "closed", `is:unmerged closed:>=${searchSince}`)
    .filter((pr) => !pr.mergedAt && inWindow(pr.closedAt, window))
    .map((pr) => {
      // 理由は、自動マージの判定のコメントがあればそれ、無ければDependabotの最後のコメント
      // (「Superseded by #N」など)
      const reason = triageCommentOf(pr.comments, pr.headRefOid)
        ?? pr.comments.findLast((c) => c.author?.login === "dependabot") ?? null;
      return {
        number: pr.number,
        title: pr.title,
        url: pr.url,
        closedAt: pr.closedAt,
        ecosystem: ecosystemLabel(pr.headRefName),
        dependencies: parseVersionChanges(pr.title, pr.body),
        reason: reason ? triageReason(reason.body).slice(0, 2000) : null,
        reasonUrl: reason?.url ?? null,
        body: trimBody(pr.body, 1500),
      };
    });

  const open = listPrs(repo, "open").map((pr) => {
    const triage = triageCommentOf(pr.comments, pr.headRefOid);
    return {
      number: pr.number,
      title: pr.title,
      url: pr.url,
      createdAt: pr.createdAt,
      ecosystem: ecosystemLabel(pr.headRefName),
      ...openPrStatus(pr),
      dependencies: dependenciesOf(repo, pr, defaultBranch, pr.headRefOid),
      reason: triage ? triageReason(triage.body).slice(0, 2000) : null,
      reasonUrl: triage?.url ?? null,
      body: trimBody(pr.body, 1500),
    };
  });

  const runs = ghJson([
    "run", "list", "--repo", repo, "--workflow", "dependabot-triage.yml", "--limit", "200",
    "--created", `>=${searchSince}`, "--json", "databaseId,conclusion,createdAt,event,url",
  ]);
  const failedRuns = runs
    .filter((run) => isFailedRun(run) && inWindow(run.createdAt, window))
    .map((run) => {
      let failedSteps = [];
      try {
        failedSteps = ghJson(["api", `repos/${repo}/actions/runs/${run.databaseId}/jobs`]).jobs
          .filter((job) => failedConclusions.has(job.conclusion))
          .flatMap((job) => {
            const steps = (job.steps ?? []).filter((s) => failedConclusions.has(s.conclusion));
            return steps.length ? steps.map((s) => `${job.name} / ${s.name}`) : [job.name];
          });
      } catch {
        // 読めなければ空のまま(Issueには「読めなかった」と書く)
      }
      return { id: run.databaseId, url: run.url, event: run.event, createdAt: run.createdAt, conclusion: run.conclusion, failedSteps };
    });

  const data = { window, merged, closed, open, failedRuns };
  summary(`## ${issueTitle(window)}`);
  summary("");
  summary(`- マージ: ${merged.map((p) => `#${p.number}`).join(" ") || "なし"}`);
  summary(`- 閉じられた: ${closed.map((p) => `#${p.number}`).join(" ") || "なし"}`);
  summary(`- 開いたまま: ${open.map((p) => `#${p.number}`).join(" ") || "なし"}`);
  summary(`- ワークフローの失敗: ${failedRuns.map((r) => r.id).join(" ") || "なし"}`);
  setOutput("data", JSON.stringify(data));
  setOutput("count", String(itemCount(data)));
}

function ensureLabel(repo) {
  try {
    gh(["api", `repos/${repo}/labels/${label.name}`]);
  } catch {
    gh(["label", "create", label.name, "--repo", repo, "--color", label.color, "--description", label.description]);
    summary(`- ラベル ${label.name} を作った`);
  }
}

function publish() {
  const repo = process.env.GITHUB_REPOSITORY;
  const data = JSON.parse(process.env.DATA);
  // 要約のジョブが失敗・スキップしたときは空。Issueは要約なしで作る(失敗を知らせることが先)
  const summaryJson = process.env.SUMMARY ? JSON.parse(process.env.SUMMARY) : null;
  const title = issueTitle(data.window);
  ensureLabel(repo);
  // 同じ週を手で実行し直しても、Issueを重ねて作らない
  const existing = ghJson(["issue", "list", "--repo", repo, "--label", label.name, "--state", "all", "--limit", "50", "--json", "title,url"])
    .find((i) => i.title === title);
  if (existing) {
    summary(`- 同じ期間のIssueがもうあるので作らなかった: ${existing.url}`);
    return;
  }
  const url = gh([
    "issue", "create", "--repo", repo, "--title", title, "--label", label.name,
    "--assignee", process.env.ASSIGNEE, "--body-file", "-",
  ], { input: renderIssue(data, summaryJson) }).trim();
  summary(`- Issueを作った: ${url}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = process.argv[2];
  if (command === "collect") collect();
  else if (command === "publish") publish();
  else throw new Error(`unknown command: ${command}`);
}
