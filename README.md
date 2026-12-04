# 聞きながら付箋マップ（geekcamp-vol7）

講義や会議の音声をリアルタイムで文字起こしし、AIが内容を**付箋**にまとめて、関係を**矢印**でつなぐWebアプリです。
「話を聞き終わってから理解する」のではなく、「話を聞きながら理解する」ことを目指します。

> 今は **土台** の段階です。音声認識 → 区切る → API → 付箋と矢印の表示 まで、ダミーのAIで一通りつながっています。

## 動かし方

```bash
npm install
npm run dev
```

**Chrome** で http://localhost:3000 を開き、「● 録音開始」を押してマイクを許可します。
マイクを使わずに試すときは、右下の「マイクなしでテスト入力」に文を入れて「送る」を押します。

Geminiを使うときは `.env.example` をコピーして `.env.local` を作り、APIキーを書きます（`.env.local` は絶対にコミットしない）。

## 処理の流れ

```
マイク ──▶ useSpeech（文字起こし・30秒ごとに区切る）
              │
              ▼
        POST /api/analyze（今はダミー → Geminiに差し替え）
              │  { cards, links }
              ▼
        Board（React Flowで付箋と矢印を表示）
```

## フォルダと担当

| ファイル | 中身 | 担当 |
|---|---|---|
| `src/lib/schema.ts` | 付箋・矢印・APIのデータの形（Zod） | **全員共通（変えるときは相談）** |
| `src/hooks/useSpeech.ts` | 音声認識、区切り、送信 | 音声処理 |
| `src/app/api/analyze/route.ts` | API、AIで要約・関係分析、出力の検証 | バックエンド・AI |
| `src/lib/mockAnalyze.ts` | AIの代わりのダミー処理（キーワードで矢印を判定） | バックエンド・AI |
| `src/components/board/Board.tsx` | 付箋と矢印の描画、自動配置 | フロントエンド |
| `src/app/page.tsx` | 3つの部品をつなぐページ | 全員 |

各ファイルの `TODO(〇〇担当)` に、次にやることを書いてあります。

## 矢印の種類

| type | 表示 | 意味 |
|---|---|---|
| `cause` | 因果 | from が原因、to が結果 |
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
