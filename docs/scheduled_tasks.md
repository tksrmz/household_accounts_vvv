# クラウドのスケジュールタスク

Claude Codeのクラウドのスケジュールタスク(旧称ルーティン)で動かしている定期の仕事の一覧。タスクの本体(プロンプト・スケジュール)はリポジトリではなく、所有者のclaude.aiアカウントにある([claude.ai/code/routines](https://claude.ai/code/routines) で見る・変える)。このファイルは、何が動いているかをリポジトリから辿れるようにするためのもの。タスクを足したり変えたりしたら、ここも直す。

## GitHub Actionsとの使い分け

- **Actionsに残すもの**: 決まった処理のCI・デプロイ・リリース。CIの完了(`workflow_run`)やコメントをきっかけに動くもの(スケジュールタスクのGitHubトリガーはPR・Release・Issueのイベントだけで、これらを受けられない)。上流が書いた文を読むClaudeに書き込みの権限を渡さない設計にしているもの(`dependabot-triage.yml`・`dependabot-weekly-summary.yml`)
- **スケジュールタスクにするもの**: 判断が要り、頻度が低い(1時間に1回より頻繁にはできない)定期の調べもの・点検
- スケジュールタスクは所有者のGitHubアカウントとして動く。作ったIssue・PR・コメントの作成者が所有者本人になるので、GitHubからは通知が来ない。代わりに、実行の結果がプッシュ通知で届く
- 機能はリサーチプレビューで、仕様が変わりうる([公式ドキュメント](https://code.claude.com/docs/en/routines))

## 一覧

| タスク | いつ動くか | やること | 結果の出し先 |
|---|---|---|---|
| 上流のclaude-code-actionの修正を見張る | 毎週木曜 09:13 | anthropics/claude-code-action#1462(headlessでレビューが終わらない)と#1467(プラグインのSkillの許可。`v1` に入ったか)の状態を確かめる。旧 `upstream-headless-agents.yml`・`upstream-skill-permission.yml` の置き換え | 変化があればラベル `upstream-watch` のIssue |
| miseのツールのバージョンを確認する | 毎月1日 10:23 | `mise.toml` のツールの新しい版を調べ、`mise.toml` と `mise.lock` を上げるPRを作る(Dependabotは `mise.toml` を更新できないため)。nodeはADR-001に合わせて22系の中だけ | PR(lockを更新できなければラベル `tool-versions` のIssue) |
| ADR-001の前提を見張る | 毎月15日 10:41 | ADRのコンテキストに書いた外部の事実(Node.jsランタイムの期限、2nd genの `onUserCreated` のGA、1st genの廃止告知)が変わっていないかを確かめる | ADR-001はIssue #66へのコメント、ほかのADRはラベル `adr-watch` のIssue |
| ライブドキュメントのずれを点検する | 毎週土曜 13:19 | `CLAUDE.md`・`docs/` のライブドキュメントとコードの食い違いを探し、ドキュメントを直すPRを作る | PR |
| リリースノートを書く | GitHub Releaseの公開時(Releaseイベントのトリガー) | `release.yml` が自動生成したGitHub Releaseの本文を、日本語のリリースノートに書き直す(元のPR一覧は残す) | Releaseの本文 |

どのタスクも、変化や対象が無い回はGitHubに何も書かない。

時刻の列は、スケジュールのタスクはJSTの時刻、イベントで動くタスクはそのイベントを書く。
