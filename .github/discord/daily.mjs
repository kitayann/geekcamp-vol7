// 日次のまとめ: MODE=stale（止まっているPR一覧） / MODE=report（その日の進捗）
import { config, repo, COLOR, cut, fitLines, mention, gh, ghAll, post } from './lib.mjs';

const mode = process.env.MODE || 'report';
const url = process.env.DISCORD_WEBHOOK_URL_DAILY || process.env.DISCORD_WEBHOOK_URL;
const now = Date.now();
const HOUR = 3600e3;
const today = new Date().toLocaleDateString('ja-JP', {
  timeZone: config.timezone ?? 'Asia/Tokyo', month: 'numeric', day: 'numeric', weekday: 'short',
});
const idleText = (ms) => (ms >= 48 * HOUR ? `${Math.floor(ms / (24 * HOUR))}日` : `${Math.floor(ms / HOUR)}時間`);
// 一覧では名前を表示するだけで通知（ping）は飛ばさない
const names = (logins) => logins.map(mention).join(' ') || '—';

async function stale() {
  const threshold = (config.staleHours ?? 24) * HOUR;
  const prs = (await ghAll(`/repos/${repo}/pulls?state=open&sort=updated&direction=asc`))
    .filter((pr) => !pr.draft && now - Date.parse(pr.updated_at) >= threshold);

  const groups = { 'レビュー待ち': [], '修正待ち': [], '承認済み・未マージ': [], 'レビュワー未設定': [] };
  for (const pr of prs) {
    const prAuthor = pr.user.login;
    const reviews = await ghAll(`/repos/${repo}/pulls/${pr.number}/reviews`);
    const latest = new Map(); // レビュワーごとの最新の判定
    for (const r of reviews) {
      if (!r.user || r.user.login === prAuthor) continue;
      if (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED') latest.set(r.user.login, r.state);
      if (r.state === 'DISMISSED') latest.delete(r.user.login);
    }
    const pending = pr.requested_reviewers.map((u) => u.login);
    const states = [...latest.values()];
    let status, waitingOn;
    if (states.includes('CHANGES_REQUESTED')) [status, waitingOn] = ['修正待ち', [prAuthor]];
    else if (pending.length) [status, waitingOn] = ['レビュー待ち', pending];
    else if (states.includes('APPROVED')) [status, waitingOn] = ['承認済み・未マージ', [prAuthor]];
    else [status, waitingOn] = ['レビュワー未設定', [prAuthor]];
    groups[status].push(
      `• [#${pr.number} ${cut(pr.title, 60)}](${pr.html_url}) — ${names(waitingOn)}｜${idleText(now - Date.parse(pr.updated_at))}動きなし`);
  }

  const fields = Object.entries(groups)
    .filter(([, lines]) => lines.length)
    .map(([name, lines]) => ({ name: `${name}（${lines.length}）`, value: fitLines(lines) }));
  if (!fields.length) return console.log('止まっているPRはありません（投稿なし）');
  await post({
    embeds: [{
      title: `📋 動きが止まっているPR（${today}）`,
      description: `${config.staleHours ?? 24}時間以上更新のないPRの整理用リストです。`,
      fields,
      color: COLOR.yellow,
      footer: { text: repo },
    }],
  }, url);
}

async function report() {
  const hours = Number(process.env.REPORT_HOURS) || 24;
  const since = now - hours * HOUR;
  const sinceIso = new Date(since).toISOString();

  const prs = await gh(`/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100`);
  const merged = prs.filter((pr) => pr.merged_at && Date.parse(pr.merged_at) >= since);
  const opened = prs.filter((pr) => Date.parse(pr.created_at) >= since && !pr.merged_at && pr.state === 'open');

  // 全ブランチのコミットを集めて重複を除く（マージコミットは除外）
  const branches = await ghAll(`/repos/${repo}/branches`, 1);
  const commits = new Map();
  for (const b of branches) {
    const list = await ghAll(`/repos/${repo}/commits?sha=${encodeURIComponent(b.name)}&since=${sinceIso}`, 1);
    for (const c of list) if (c.parents.length < 2) commits.set(c.sha, c);
  }
  const byUser = new Map();
  for (const c of commits.values()) {
    const who = c.author?.login ?? c.commit.author.name;
    if (config.ignoreBots && c.author?.type === 'Bot') continue;
    if (!byUser.has(who)) byUser.set(who, []);
    byUser.get(who).push(cut(c.commit.message.split('\n')[0], 70));
  }
  // 一覧ではなく、短い文章で伝える
  const list = (items, fmt, max = 5) =>
    items.slice(0, max).map(fmt).join('、') + (items.length > max ? ` ほか${items.length - max}件` : '');
  const prText = (pr) => `[#${pr.number} ${cut(pr.title, 40)}](${pr.html_url})（${mention(pr.user.login)}）`;
  const users = [...byUser].sort((a, b) => b[1].length - a[1].length);

  const sentences = [
    merged.length && `${list(merged, prText)} がマージされました。`,
    opened.length && `新しく ${list(opened, prText)} のPRが作成されました。`,
    users.length && `コミットは ${list(users, ([who, msgs]) => `${mention(who)} が${msgs.length}件`, 8)}でした。`,
  ].filter(Boolean);
  if (!sentences.length) return console.log('本日の動きはありません（投稿なし）');
  await post({
    embeds: [{
      title: `📣 本日の進捗（${today}）`,
      description: cut(sentences.join('\n'), 4000),
      color: COLOR.blue,
      footer: { text: repo },
    }],
  }, url);
}

if (mode === 'stale' || mode === 'both') await stale();
if (mode === 'report' || mode === 'both') await report();
