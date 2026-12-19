# 聞きながら付箋マップ（geekcamp-vol7）

講義や会議の音声をリアルタイムで文字起こしし、AIが内容を**付箋**にまとめて、関係を**矢印**でつなぐWebアプリです。
「話を聞き終わってから理解する」のではなく、「話を聞きながら理解する」ことを目指します。

> マイクの音声、または録音ファイルを文字起こしし、文どうしの関係（因果・対比など）を付箋と矢印で表示します。
> `GEMINI_API_KEY` が無いときは、ダミーのAI（つなぎ言葉で判定）で動きます。

## 動かし方

```bash
npm install
npm run dev
```

**Chrome** で http://localhost:3000 を開き、「● 録音開始」を押してマイクを許可します。
声を拾いにくいときは、使うマイクを選び直すか、録音中に出る「感度」を上げます（音を最大16倍まで持ち上げてから音声認識に渡します）。
マイクを使わずに試すときは、右下の「マイクなしでテスト入力」に文を入れて「送る」を押します。
録音済みの音声は「録音ファイルを読み込む」で選びます（mp3・wav・m4a など、30MBまで。Geminiのキーが必要）。

## Gemini のAPIキー（各自で作る）

APIキーは**メンバー間で共有しません**。使う人がそれぞれ自分のキーを作ってください。無料枠の範囲ならお金はかかりません。

1. https://aistudio.google.com/apikey を開き、自分のGoogleアカウントでログインする
2. 「APIキーを作成」を押す（プロジェクトを聞かれたら新しく作る）
3. プロジェクトのフォルダで `.env.example` をコピーして `.env.local` を作り、作ったキーを書く

   ```bash
   cp .env.example .env.local
   ```

   ```
   GEMINI_API_KEY=作ったキー
   ```

4. `npm run dev` を起動し直す（`.env.local` は起動時に読み込まれる）

注意すること：

- `.env.local` は**絶対にコミットしない**（`.gitignore` で除外済み）。キーをDiscordやPRに貼らない
- キーが漏れたかもと思ったら、同じページでそのキーを削除して作り直す
- 無料枠では、送った内容がGoogleのサービス改善に使われることがある。個人情報や外に出せない音声は流さない
- モデルを変えるときは `GEMINI_MODEL` も書く（省略時は速さ優先の `gemini-3.5-flash-lite`。混み合っているときは `gemini-3.8-flash` に自動で切り替え）

**キーが無くても開発できます。** キーが無いと、付箋と矢印はダミーの判定（つなぎ言葉で判断）で動きます。マイクの文字起こし、付箋ボード、画面まわりの作業はキー無しで進められます。キーが必要なのは、Geminiによる本物の分析・聞き間違いの補正と、録音ファイルの文字起こしだけです。

## Cloud Run へのデプロイ

`Dockerfile` と `next.config.ts` の `output: "standalone"` で、Google Cloud Run に置けます。
手元に Docker が無くても、`gcloud` がソースを Cloud Build に送ってイメージを作ります。

1. 使うサービスを有効にする（プロジェクトごとに1回）

   ```bash
   gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com
   ```

2. GeminiのAPIキーを Secret Manager に入れる（1回）。実行したらキーを貼り付けて Enter、最後に Ctrl+D

   ```bash
   gcloud secrets create gemini-api-key --data-file=-
   ```

3. Cloud Run がそのシークレットを読めるようにする（1回）。`PROJECT_NUMBER` は `gcloud projects describe $(gcloud config get project) --format='value(projectNumber)'` で調べる

   ```bash
   gcloud secrets add-iam-policy-binding gemini-api-key --member="serviceAccount:PROJECT_NUMBER-compute@developer.gserviceaccount.com" --role="roles/secretmanager.secretAccessor"
   ```

4. デプロイする（コードを変えたら、これだけ実行し直せばよい）

   ```bash
   gcloud run deploy kikinagara --source . --region asia-northeast1 --allow-unauthenticated --memory 1Gi --timeout 1800 --max-instances 3 --set-secrets GEMINI_API_KEY=gemini-api-key:latest
   ```

   最後に表示される `Service URL` を開く。マイクはHTTPSでないと使えないが、Cloud Run のURLはHTTPSなのでそのまま使える。

注意すること：

- `--allow-unauthenticated` で**URLを知っていれば誰でも使える**。使うたびにデプロイした人のGeminiのキーが消費されるので、URLを広く公開しない。`--max-instances` で同時に動く台数を抑えている
- `--timeout 1800`（30分）は、長い録音の文字起こしが混み合って再試行しても途中で切れないようにするため
- Cloud Run は1リクエスト32MiBまでなので、録音ファイルは30MBまで（`MAX_AUDIO_MB`）にしてある
- 使っていないときは0台になるので、最初のアクセスだけ起動に数秒かかる

## 処理の流れ

```
マイク ──▶ useMicCapture（マイク選択・音量の持ち上げ）
       ──▶ useSpeech（ブラウザの音声認識・話の切れ目で区切る）──┐
録音ファイル ──▶ POST /api/transcribe（Geminiで文字起こし）──┤ 数文ずつ
                                                          ▼
        POST /api/analyze（Geminiで付箋と関係を判断。キーが無ければダミー）
              │  { cards, links }   ※前の結果を踏まえるため1つずつ順番に送る
              ▼
        Board（Dagreで関係に応じて自動配置）＋ 右側の「関係」タブ（文章で一覧）
```

## フォルダと担当

| ファイル | 中身 | 担当 |
|---|---|---|
| `src/lib/schema.ts` | 付箋・矢印・APIのデータの形（Zod） | **全員共通（変えるときは相談）** |
| `src/hooks/useSpeech.ts` | 音声認識、区切り、送信 | 音声処理 |
| `src/hooks/useMicCapture.ts` | マイクの音の処理（選択・持ち上げ）と音量メーター | 音声処理 |
| `src/app/api/analyze/route.ts` | API、AIで要約・関係分析、出力の検証 | バックエンド・AI |
| `src/app/api/transcribe/route.ts` | 録音ファイルの文字起こしAPI | 音声処理・バックエンド |
| `src/lib/gemini.ts` | Geminiへの指示文と呼び出し（サーバー側専用） | バックエンド・AI |
| `src/lib/mockAnalyze.ts` | AIの代わりのダミー処理（キーワードで矢印を判定） | バックエンド・AI |
| `src/components/board/Board.tsx` | 付箋と矢印の描画、自動配置 | フロントエンド |
| `src/app/page.tsx` | 3つの部品をつなぐページ | 全員 |

各ファイルの `TODO(〇〇担当)` に、次にやることを書いてあります。

## 矢印の種類

| type | 表示 | 意味 |
|---|---|---|
| `cause` | 因果 | from が原因、to が結果（原因が上、結果が下に並ぶ） |
| `example` | 具体例 | to が from の具体例 |
| `supplement` | 補足 | from が to を補足 |
| `contrast` | 対比 | from と to が対比・反対の関係 |

`status` が `proposed` の矢印はAIの提案（点線）、`confirmed` は確定（実線）です。

## チームのルール

- `main` に直接プッシュしない。機能ごとにブランチを作る（例：`feature/gemini`）
- 作業を始める前に `git switch main` → `git pull` で最新にしてからブランチを作る
- PRを出したら、Discordでレビュー担当にメンションする
  - くに → kitayann / kitayann → l_h / l_h → くに
- 見たら何かしらのリアクションをつける。進捗はこまめに報告する
- 開発で使うブラウザは Chrome
