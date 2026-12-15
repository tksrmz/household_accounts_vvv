# AIエージェントから使うためのMCPサーバー 設計書

- 作成日: 2026-12-12
- 関連: [architecture.md](../architecture.md)、[firestore_schema.md](../firestore_schema.md)、[firestore_constraints.md](../firestore_constraints.md)、[mcp_server/README.md](../../mcp_server/README.md)
- 参考: Goal to Do（tksrmz/goal-to-do-flutter）の `mcp_server/` と DES-002。同じ構成をこのアプリに合わせて移したもの
- 種別: スナップショット(作成時点の決定。現在の正はコードと `mcp_server/README.md`)

## 1. 目的と範囲

AIエージェント（claude.ai の Web・スマホアプリ・デスクトップアプリ、プロジェクトの Claude など）との会話から、家計簿の資産・カテゴリ・記録を読み書きできるようにする。たとえば「今月の食費はあといくら使える？」と聞くと予算の残りを答え、「ランチ 1200 円、財布から食費で」と頼むと記録をつける。

| 項目 | 内容 |
|------|------|
| 方式 | リモート MCP サーバーを Cloud Run に置き、claude.ai の**カスタムコネクタ**として登録する |
| 対象のデータ | 1人の利用者の個人ノートと、その利用者のペアとの共有ノート。プロジェクトは開発用・本番用のどちらにもデプロイでき、まず開発用で試す |
| 守ること | アプリと同じ書き込みの形・原子性・検証と、Firestore Rules。アプリから見て、AIエージェントが書いたデータと画面で書いたデータに違いがないこと |

### やらないこと

- 複数ユーザーへの対応（コネクタのディレクトリへの公開など）
- 記録の編集（アプリにも無い。消してつけ直す）
- ユーザー名・ペアの設定の変更

## 2. 方式

Goal to Do の DES-002 と同じ決定をとる。理由も同じなので要点だけを書く。

| 決定 | 内容 | 理由 |
|------|------|------|
| サーバーの置き場所 | リモート（Cloud Run） | スマホやプロジェクトの Claude から使うため。ローカルの MCP サーバーではその PC からしか使えない |
| Claude からの認証 | 固定の API キー（`X-API-Key` ヘッダー） | 利用者は1人。OAuth の認可サーバーを自作する量とリスクに見合わない。`Authorization` ヘッダーは Cloud Run の前段が Google のトークンとして検証して 401 を返すので使えない |
| Firestore への認証 | Admin SDK で利用者のカスタムトークンを作り、クライアント SDK でその利用者としてログインする | Firestore Rules が効く。誤りがあっても影響は利用者のデータの範囲にとどまる。サービスアカウントに Firestore の権限を与えない |
| 実装言語 | TypeScript（Node.js） | 公式の MCP SDK が Streamable HTTP に対応し、Firebase の JS SDK がサーバーでも Rules の効く形で読み書きできる。Dart にはどちらも無い |
| Node.js | `mise.toml` の `node`（22） | リポジトリのツールのバージョンは `mise.toml` が唯一の正。Node 22.18 以降は TypeScript の型を取り除いてそのまま実行できるので、ビルドの手順は無い |
| Firestore の SDK | Firestore Lite（`firebase/firestore/lite`） | リスナーやキャッシュを持たない REST ベースの SDK で、リクエストごとに読み書きするサーバーに向く。`WriteBatch`・`runTransaction`・`increment`・`serverTimestamp` が使える |

コードは `mcp_server/` に置く（Firebase にデプロイするものではないので `firebase/` の外）。MCP はステートレスに動かす（セッション ID を発行しない）。

## 3. ツール

| ツール | 内容 | 注釈 |
|--------|------|------|
| `list_properties` | 資産と残高、その合計 | 読み取り専用 |
| `list_categories` | 収入カテゴリと、支出カテゴリ（予算付き） | 読み取り専用 |
| `list_records` | 期間（既定は今月、両端を含み最大366日）の記録。カテゴリ・資産の名前と収支を付ける | 読み取り専用 |
| `get_summary` | 1か月の収支と、支出カテゴリごとの予算の消化（`BudgetSummary`）。暦月か16日始まりの月度（`FiscalMonth`） | 読み取り専用 |
| `add_record` | 収入・支出・振替をつける | |
| `delete_record` | 記録を消し、残高への増減を打ち消す | 破壊的 |
| `create_property` / `update_property` / `delete_property` | 資産の作成・編集・削除 | 削除は破壊的 |
| `create_category` / `update_category` / `delete_category` | カテゴリの作成・編集・削除 | 削除は破壊的 |

- どのツールも `notebook`（`personal` が既定、`shared` は共有ノート）を受け取る。共有ノートの pairId は、アプリと同じく `privateProfiles/{uid}.sharedNote.ref` から読む。ペアが無ければ理由を返す
- 金額は円の整数。日付は `YYYY-MM-DD` で、利用者のタイムゾーン（環境変数 `TIME_ZONE`、既定は `Asia/Tokyo`）の日付
- 削除のツールの説明には「元に戻せないので、先に利用者に確かめる」ことを書き、サーバーの instructions にも書く
- 削除された資産・カテゴリを参照する記録は、名前を `null` にして返す（アプリの「削除済み」）

### 検証

アプリの入力画面と値型（`lib/domain/models/` の `isValid`）と同じ条件をサーバーでも確かめ、理由を返す。Firestore Rules も同じ制約を課すが、Rules の拒否では理由が分からないため。

| 値 | 条件 |
|----|------|
| 記録の日付 | 今日以前で、2000-01-01 以降（記録入力の DatePicker と `submit` と同じ。Rules には無い制約） |
| 金額 | 1以上の整数 |
| メモ | 100文字以下（Dart の `String.length` と同じく UTF-16 の長さで数える） |
| 名前（資産・カテゴリ） | 1〜20文字。アプリと同じく前後の空白は取り除かない |
| 予算 | 0以上の整数。収入カテゴリには付けられない |
| 残高 | 整数（負もよい） |
| 振替 | 振替元と振替先が違う資産 |
| 参照 | 記録のカテゴリ（その種別のもの）と資産が存在する |

編集のツールは渡したフィールドだけを書く（エディタと同じく、編集していないフィールドを古い値で書き戻さない）。何も渡されなければ書かずに成功とする。

## 4. 読み取りと書き込み

アプリの Firestore 実装（`lib/data/repositories/`）と同じ書き方にする（[architecture.md](../architecture.md) の「記録と資産残高」）。

- **記録の作成**: `WriteBatch` で記録の作成と資産残高の `increment` をまとめて書く。書く形は Rules の7フィールド版（`date`・`amount`・`note`・`createdAt`・`type` と参照）。`date` は利用者のタイムゾーンの0時（アプリの `DateUtils.dateOnly` と同じ）、`createdAt` は `serverTimestamp()`、参照は `{ref: DocumentReference}`。廃止した `hasCheckedOut` は書かない
- **記録の削除**: `runTransaction` で保存されている記録を読み直し、その内容で残高を打ち消す。資産が既に無ければその打ち消しを飛ばす
- **期間の読み取り**: 3つのコレクションを `date` の範囲（利用者のタイムゾーンの0時が境目）で読む。単一フィールドの範囲なので、複合インデックスは要らない
- **形の正しくないドキュメント**: 読み飛ばさずにツールを失敗させる。アプリも同じ画面をエラーにし、読み飛ばすと集計が黙って欠けるため

読み取りの件数は、記録の一覧で期間内の記録の件数に、資産とカテゴリの件数を足した分になる。期間を最大366日に絞り、一度に読む量を抑える。

## 5. セキュリティ

| 対策 | 内容 |
|------|------|
| API キー | 32バイトのランダムな値。Secret Manager に置き、Cloud Run には環境変数として渡す。定数時間で照合し、無いか違えば `401`。用途ごとに別のキー（`API_KEY_<名前>`）を発行でき、1本ずつ取り替え・無効にできる |
| Firestore の権限 | 利用者としてログインし、Rules を効かせる。サービスアカウントに Firestore の権限を与えない |
| サービスアカウント | 専用のもの（`household-accounts-mcp@<project>.iam.gserviceaccount.com`）に、自分自身のトークン作成者と API キーのシークレットの読み取りだけを与える |
| ログ | 記録のメモや名前はログに出さない。ツール名と結果（成功・失敗の種類）だけを出す |
| 公開範囲 | Cloud Run は未認証の呼び出しを許す（claude.ai から呼ぶため）。サーバー側で API キーを必須にする |
| 費用の上限 | 最大インスタンス数1、最小0。予算アラートを設定する |

本番にデプロイすると、API キーを持つ者は利用者の家計簿（共有ノートを含む）を読み書きできる。キーはコネクタの登録に使ったら手元から消し、漏れたら取り替える。

## 6. 環境と費用

| 項目 | 設定 |
|------|------|
| プラン | Blaze（Cloud Run・Secret Manager・Cloud Build を使う。本番は Cloud Functions のため既に Blaze） |
| Cloud Run | `asia-northeast1`、最小インスタンス数0、最大1 |
| 必要な API | Cloud Run、Cloud Build、Artifact Registry、Secret Manager、IAM Service Account Credentials |
| ウェブアプリ | Firebase プロジェクトにウェブアプリを追加し、その API キーを `FIREBASE_WEB_API_KEY` にする（アプリは Android・iOS だけで、ウェブの設定が無いため） |

個人で使う程度なら各サービスの無料枠に収まり、0円の見込み。最小インスタンス数0なので、しばらく使わなかった後の最初の呼び出しは起動の分だけ遅くなる。

## 7. テストとデプロイ

| 種類 | 内容 |
|------|------|
| 単体テスト | 日付と期間（タイムゾーンの0時、月度）、集計、検証、ツール（メモリ上のストアに対して MCP クライアントで呼ぶ） |
| 結合テスト | Auth・Firestore エミュレータ（`firebase/firestore.rules`）に対してツールを呼び、Rules に通ること、アプリと同じ形で保存されること、残高が増減することを確かめる。共有ノートも確かめる |
| CI | `mcp_server/` や Rules を変えた PR で、型チェック・単体テスト・結合テスト・Dockerfile の Node のバージョンの確認・コンテナのビルドを走らせる（[mcp-server.yml](../../.github/workflows/mcp-server.yml)）。Dependabot に `mcp_server/` の npm を加え、自動マージの判定（`dependabot-triage`）は MCP Server CI の成功を待つ |
| デプロイ | `gcloud run deploy --source mcp_server`。利用者が手で行う（手順は [mcp_server/README.md](../../mcp_server/README.md)） |

## 8. 今後の見直し

| きっかけ | 見直すこと |
|---------|-----------|
| アプリの書き込みの形・Rules・値型の検証を変える | `mcp_server/src/data/codec.ts`・`src/domain/validation.ts` も合わせて変える（結合テストが Rules とのずれを検出する） |
| 複数の利用者に使ってもらう | 認証を OAuth に切り替える |
| 記録の編集をアプリに足す | MCP にも編集のツールを足すか |
| 本番のデプロイを CI でしたくなる | Cloud Functions と同じく、承認付きのワークフローでデプロイするか |
