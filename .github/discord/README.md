# Discord 連携

GitHub Actions と Discord の Webhook で、リポジトリの動きを Discord に流します。サーバーは不要です。

## 届くもの

| 種類 | タイミング | 内容 |
|---|---|---|
| GitHub 通知 | その都度 | コミット、PR の作成・マージ・クローズ、レビュー、コメント |
| 止まっている PR 一覧 | 毎朝 9:30 | 24 時間以上動きのない PR を状態別に一覧（通知音なし） |
| 本日の進捗 | 毎日 18:30 | マージ・新規 PR・人ごとのコミット数を短い文章で（通知音なし） |

PR が作られると、作成者に応じたレビュワーを GitHub 上で設定し、Discord でメンションします。
レビューが付くと PR 作成者にメンションします。日次の 2 つは、該当がない日は投稿しません。

## 設定（Settings → Secrets and variables → Actions）

**Secrets**

| Name | 値 |
|---|---|
| `DISCORD_WEBHOOK_URL` | GitHub 通知用チャンネルの Webhook URL |
| `DISCORD_WEBHOOK_URL_DAILY` | タスク整理用チャンネルの Webhook URL（省略すると上と同じチャンネル） |

**Variables**（1 行に 1 件、`左=右`）

`DISCORD_USERS` … GitHub ユーザー名 = Discord ユーザー ID

```text
alice=111111111111111111
bob=222222222222222222
```

`DISCORD_REVIEWERS` … PR 作成者 = レビュワー（複数はカンマ区切り、`*` は表にない人）

```text
alice=bob
bob=alice
*=alice
```

Discord のユーザー ID は、開発者モードをオンにして名前を右クリック →「ユーザー ID をコピー」で取れます。

## その他の設定

`config.json` で変えられます。

- `pushBranches`: コミット通知の対象ブランチ（`["*"]` は全ブランチ、`["main"]` で main のみ）
- `staleHours`: 「止まっている」と見なす時間（既定 24）
- `ignoreBots`: Bot の動きを通知しない（既定 true）
- `autoRequestReviewers`: GitHub 上でもレビュワーを自動設定する（既定 true）

投稿時刻は `.github/workflows/discord-daily.yml` の cron（UTC 表記）で変えます。

## 注意

- ワークフローはデフォルトブランチに入って初めて全機能が動きます。
- フォークからの PR は通知されません（GitHub が Secrets を渡さないため）。
- 日次まとめは Actions タブの「Discord daily」→「Run workflow」で手動実行できます。
