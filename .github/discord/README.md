# Discord 連携

PR が作られたら、Discord のチャンネルに通知します。GitHub Actions と Discord の Webhook だけで動くので、サーバーは要りません。

通知には、PR の番号・タイトル・作成者・ブランチ（`作業ブランチ → 取り込み先`）・本文の最初の 500 文字が入ります。ドラフトの PR は「📝 ドラフトPR作成」と表示されます。

## 設定（Settings → Secrets and variables → Actions → Secrets）

| Name | 値 |
|---|---|
| `DISCORD_WEBHOOK_URL` | 通知を流したいチャンネルの Webhook URL |

Webhook URL は、Discord のチャンネルの「設定 → 連携サービス → ウェブフック → 新しいウェブフック」で作れます。

## 注意

- このワークフローが `main` に入ってから作られた PR だけが通知されます。
- フォークからの PR は通知されません（GitHub が Secret を渡さないため）。
- PR 本文に `@everyone` などがあっても、Discord で通知音は鳴りません。
