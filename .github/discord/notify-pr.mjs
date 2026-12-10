// PRが作られたらDiscordに通知する（GitHub Actionsから呼ばれる）
import { readFileSync } from 'node:fs';

const url = process.env.DISCORD_WEBHOOK_URL;
if (!url) {
  // フォークからのPRなど、Secretが渡されないときは何もしない
  console.log('DISCORD_WEBHOOK_URL が無いので通知をスキップします');
  process.exit(0);
}

const { pull_request: pr, repository } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
const cut = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s || '');

const message = {
  embeds: [{
    author: { name: pr.user.login, icon_url: pr.user.avatar_url, url: pr.user.html_url },
    title: cut(`${pr.draft ? '📝 ドラフトPR作成' : '🟢 PR作成'}: #${pr.number} ${pr.title}`, 256),
    url: pr.html_url,
    description: cut(pr.body, 500),
    color: pr.draft ? 0x8b949e : 0x2da44e,
    footer: { text: `${repository.name} · ${pr.head.ref} → ${pr.base.ref}` },
  }],
  allowed_mentions: { parse: [] }, // PR本文の @everyone などで通知が飛ばないようにする
};

const res = await fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(message),
});
if (!res.ok) {
  console.error(`Discordへの送信に失敗しました（${res.status}）: ${await res.text()}`);
  process.exit(1);
}
console.log(`#${pr.number} の作成を通知しました`);
