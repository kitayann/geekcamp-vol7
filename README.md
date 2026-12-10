# 聞きながら付箋マップ（geekcamp-vol7）

講義や会議の音声をリアルタイムで文字起こしし、AIが内容を**付箋**にまとめて、関係を**矢印**でつなぐWebアプリです。
「話を聞き終わってから理解する」のではなく、「話を聞きながら理解する」ことを目指します。

> マイクの音声、または録音ファイルを文字起こしし、文どうしの関係（因果・並列など）を付箋と矢印で表示します。
> `GEMINI_API_KEY` が無いときは、ダミーのAI（つなぎ言葉で判定）で動きます。

## 動かし方

```bash
npm install
npm run dev
```

**Chrome** で http://localhost:3000 を開き、「● 録音開始」を押してマイクを許可します。
声を拾いにくいときは、使うマイクを選び直すか、録音中に出る「感度」を上げます（音を最大16倍まで持ち上げてから音声認識に渡します）。
マイクを使わずに試すときは、右下の「マイクなしでテスト入力」に文を入れて「送る」を押します。
録音済みの音声は「録音ファイルを読み込む」で選びます（mp3・wav・m4a など、100MBまで。Geminiのキーが必要）。

Geminiを使うときは `.env.example` をコピーして `.env.local` を作り、APIキーを書きます（`.env.local` は絶対にコミットしない）。
モデルを変えるときは `GEMINI_MODEL` も書きます（省略時は速さ優先の `gemini-3.5-flash-lite`。混み合っているときは `gemini-3.8-flash` に自動で切り替え）。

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
| `parallel` | 並列 | 同じ立場で並ぶ項目（「まず/次に」「また」など）。向きなし・横に並ぶ |
| `example` | 具体例 | from が to の具体例 |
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
