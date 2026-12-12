# 家計簿 MCP サーバー

AI エージェント（claude.ai の Web・スマホ・デスクトップ・プロジェクトの Claude など）から、家計簿の資産・カテゴリ・記録を読み書きするためのリモート MCP サーバー。設計は [docs/features/202612_mcp_server.md](../docs/features/202612_mcp_server.md) を参照。

- Cloud Run で動かし、claude.ai のカスタムコネクタとして登録する
- Claude からは API キー（`X-API-Key: <キー>` ヘッダー）で呼ぶ。`Authorization` ヘッダーは使えない（Cloud Run の前段が Google のトークンとして検証し、コンテナに届く前に 401 を返すため）
- サーバーはカスタムトークンで利用者としてログインし、Firestore Rules が効く形で Firestore を読み書きする
- 書き込みの形と検証はアプリ（`lib/data/repositories/`・`lib/domain/models/`）の移植（`src/data/`・`src/domain/`）。アプリの書き込みの形や Rules を変えるときは、こちらも変える

## ツール

| ツール | 内容 |
|--------|------|
| `list_properties` | 資産と残高、その合計 |
| `list_categories` | 収入カテゴリと、支出カテゴリ（予算付き） |
| `list_records` | 期間（既定は今月、最大366日）の記録。カテゴリ・資産の名前と収支の合計を付ける |
| `get_summary` | 1か月（暦月か16日始まりの月度）の収支と、支出カテゴリごとの予算の消化 |
| `add_record` | 収入・支出・振替をつける。資産の残高も同時に増減する |
| `delete_record` | 記録を消し、残高への増減を打ち消す |
| `create_property` / `update_property` / `delete_property` | 資産の作成・編集（名前・残高）・削除 |
| `create_category` / `update_category` / `delete_category` | カテゴリの作成・編集（名前・予算）・削除 |

どのツールも `notebook`（`personal`＝個人のノート（既定）、`shared`＝ペアと共有するノート）を受け取る。

## 開発

Node は TypeScript の型を取り除いてそのまま実行するので、ビルドの手順はない（`tsc` は型チェックだけに使う）。Node のバージョンはリポジトリ直下の `mise.toml` の `node`。

```sh
npm --prefix mcp_server ci              # 初回のみ
npm --prefix mcp_server run typecheck   # 型チェック
npm --prefix mcp_server test            # 単体テスト（ドメインとツール）
cd firebase && npx --yes firebase-tools@<mise.tomlのfirebaseのバージョン> emulators:exec --only auth,firestore --project demo-household-accounts "npm --prefix ../mcp_server run test:emulator"   # エミュレータでの結合テスト
```

結合テストは、Auth エミュレータと Firestore エミュレータ（`firebase/firestore.rules` を読み込む）に対してツールを呼び、Rules に拒否されずに読み書きでき、アプリと同じ形で保存されることを確かめる。Firebase CLI を npm から取る理由は [CLAUDE.md](../CLAUDE.md) の Monorepo の Notes と同じ。PR では [MCP Server CI](../.github/workflows/mcp-server.yml) が同じことを走らせる。

## 環境変数

| 名前 | 内容 |
|------|------|
| `API_KEY` | Claude が送る API キー。43文字以上。Secret Manager から渡す |
| `API_KEY_<名前>` | 追加の API キー（任意、例: `API_KEY_PHONE`）。`API_KEY` と同じ条件。`API_KEY` とどれか1つに一致すれば通す。名前は英大文字・数字・`_` |
| `FIREBASE_UID` | データを読み書きする利用者の UID（Firebase コンソールの Authentication > Users の「ユーザー UID」） |
| `FIREBASE_PROJECT_ID` | デプロイ先の Firebase プロジェクト（`household-accounts-dev-15106` か `household-accounts-1129d`） |
| `FIREBASE_WEB_API_KEY` | そのプロジェクトのウェブアプリの API キー（秘密ではない。下の「初回の準備」の 3） |
| `TIME_ZONE` | 「今日」と記録の日付の境目（0時）を決めるタイムゾーン。アプリを使う端末に合わせる。既定は `Asia/Tokyo` |
| `PORT` | 待ち受けるポート。Cloud Run が設定する。既定は `8080` |

## 初回の準備

まず開発用（`household-accounts-dev-15106`）で試し、問題なければ本番用（`household-accounts-1129d`）にも同じ手順でデプロイする。本番は実際の家計簿のデータを読み書きするので、利用者の UID と API キーの扱いに注意する。

1〜3 はコンソールで、4 以降はシェルで行う。

1. **Blaze プランか確かめる**: Cloud Run・Secret Manager・Cloud Build を使うので Blaze が要る（本番は Cloud Functions を使っているので既に Blaze）
2. **予算アラートを設定する**: Google Cloud コンソール > お支払い > 予算とアラートで、少額の予算を作る（アラートが届くだけで、課金は止まらない）
3. **ウェブアプリの API キーを得る**: このアプリは Android・iOS だけなので、Firebase コンソール > プロジェクトの設定 > マイアプリで「ウェブアプリを追加」し、表示される `apiKey` を控える（Hosting の設定は要らない）。サーバーはこのキーで Firebase Auth にログインする
4. **変数を決める**（以降のコマンドで使う）

   ```sh
   PROJECT=household-accounts-dev-15106   # 本番は household-accounts-1129d
   REGION=asia-northeast1
   SA=household-accounts-mcp@${PROJECT}.iam.gserviceaccount.com
   ```

5. **API を有効にする**

   ```sh
   gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
     secretmanager.googleapis.com iamcredentials.googleapis.com --project "$PROJECT"
   ```

6. **サービスアカウントを作る**: 自分自身のトークン作成者（カスタムトークンの署名用）だけを与える。Firestore の権限は与えない

   ```sh
   gcloud iam service-accounts create household-accounts-mcp --display-name "Household Accounts MCP server" --project "$PROJECT"
   gcloud iam service-accounts add-iam-policy-binding "$SA" \
     --member "serviceAccount:$SA" --role roles/iam.serviceAccountTokenCreator --project "$PROJECT"
   ```

7. **API キーを作り、Secret Manager に入れる**: キーはファイルに書き出し、コネクタに登録したら消す

   ```sh
   mise exec -- node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))" > mcp-api-key.txt
   gcloud secrets create household-accounts-mcp-api-key --data-file mcp-api-key.txt --project "$PROJECT"
   gcloud secrets add-iam-policy-binding household-accounts-mcp-api-key \
     --member "serviceAccount:$SA" --role roles/secretmanager.secretAccessor --project "$PROJECT"
   ```

## デプロイ

`<UID>` は利用者の UID、`<WEB_API_KEY>` は初回の準備の 3 で控えた `apiKey` に置き換える。`--source` で `mcp_server/` を Cloud Build に送り、[Dockerfile](Dockerfile) からコンテナを作る。

```sh
gcloud run deploy household-accounts-mcp --source mcp_server --region "$REGION" --project "$PROJECT" \
  --service-account "$SA" --allow-unauthenticated \
  --min-instances 0 --max-instances 1 \
  --set-env-vars "FIREBASE_PROJECT_ID=$PROJECT,FIREBASE_WEB_API_KEY=<WEB_API_KEY>,FIREBASE_UID=<UID>,TIME_ZONE=Asia/Tokyo" \
  --set-secrets "API_KEY=household-accounts-mcp-api-key:latest"
```

- 初回は Artifact Registry のリポジトリ（`cloud-run-source-deploy`）を作るか聞かれるので、`Y` で答える
- `--allow-unauthenticated` は、claude.ai から呼べるようにするため。API キーがなければサーバーが `401` を返す
- 終わると URL（`https://household-accounts-mcp-….run.app`）が表示される。キーなしで呼んで `401`（本文が `{"error":"invalid_api_key"}`）になれば動いている: `curl -i -X POST <URL>/mcp`
- 2回目以降は、環境変数とシークレットを指定しなくてよい（前回の値が残る）。`--set-secrets` を付けると、追加したキー（`API_KEY_<名前>`）が外れるので付けない

  ```sh
  gcloud run deploy household-accounts-mcp --source mcp_server --region "$REGION" --project "$PROJECT"
  ```

## Claude への登録

1. claude.ai の「設定 > コネクタ」で「カスタムコネクタを追加」を選ぶ
2. 名前に `家計簿`（本番と開発用の両方を登録するなら `家計簿 (dev)` などで分ける）、URL に `<デプロイで表示された URL>/mcp` を入れる
3. 認証の方法で **API キー** を選び、`mcp-api-key.txt` の中身を貼り、送り方（ヘッダー名）を `x-api-key` にする。API キーの選択肢がなければ「詳細設定」の「リクエストヘッダー」に、名前 `x-api-key`、値にキーをそのまま入れて追加する。`authorization` は選ばない（Cloud Run の前段で 401 になる）
4. 追加したら `mcp-api-key.txt` を消す（キーは Secret Manager と claude.ai に残る）
5. 会話で「今月の家計簿の収支を見せて」「今日のランチ 1200 円を財布から食費でつけて」などと頼み、ツールが呼ばれることを確かめる

参考: [カスタムコネクタの追加（Claude）](https://claude.com/docs/connectors/custom/add-unlisted)

## キーを取り替える

```sh
mise exec -- node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))" > mcp-api-key.txt
gcloud secrets versions add household-accounts-mcp-api-key --data-file mcp-api-key.txt --project "$PROJECT"
gcloud run services update household-accounts-mcp --region "$REGION" --project "$PROJECT" \
  --update-secrets "API_KEY=household-accounts-mcp-api-key:latest"
```

そのあと claude.ai のコネクタのキーを貼り替え、`mcp-api-key.txt` を消す。追加したキーを取り替えるときは、シークレットの名前と環境変数の名前をそのキーのものにする。

## キーを追加する

今のキーを残したまま、別の用途（別の AI エージェント、手元からの動作確認など）のキーを発行する。用途ごとにシークレットと環境変数（`API_KEY_<名前>`）を分けるので、あとで1本だけ取り替えたり無効にしたりできる。`<name>` と `<NAME>` は用途を表す名前（例: `agent` と `AGENT`）に置き換える。

```sh
mise exec -- node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))" > mcp-api-key.txt
gcloud secrets create household-accounts-mcp-api-key-<name> --data-file mcp-api-key.txt --project "$PROJECT"
gcloud secrets add-iam-policy-binding household-accounts-mcp-api-key-<name> \
  --member "serviceAccount:$SA" --role roles/secretmanager.secretAccessor --project "$PROJECT"
gcloud run services update household-accounts-mcp --region "$REGION" --project "$PROJECT" \
  --update-secrets "API_KEY_<NAME>=household-accounts-mcp-api-key-<name>:latest"
```

そのあとキーを使う側に登録し、`mcp-api-key.txt` を消す。

## キーを無効にする

追加したキーを無効にするときは、環境変数を外してからシークレットを消す。`API_KEY` は外せない（キーが1つもないとサーバーが起動しない）ので、取り替える。

```sh
gcloud run services update household-accounts-mcp --region "$REGION" --project "$PROJECT" \
  --remove-secrets "API_KEY_<NAME>"
gcloud secrets delete household-accounts-mcp-api-key-<name> --project "$PROJECT"
```
