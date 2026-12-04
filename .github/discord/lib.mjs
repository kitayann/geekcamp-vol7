import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
export const config = JSON.parse(readFileSync(join(here, 'config.json'), 'utf8'));

/**
 * GitHubのVariablesに貼った対応表を読む。1行に1件「左=右」の形式。
 *   DISCORD_USERS:      GitHubユーザー名=DiscordユーザーID
 *   DISCORD_REVIEWERS:  PR作成者=レビュワー,レビュワー   （* はその他全員）
 * JSON（{...}）で書いてもよい。設定されていれば config.json より優先する。
 */
export function parseTable(text, multi = false) {
  text = (text ?? '').trim();
  if (!text) return null;
  if (text.startsWith('{')) return JSON.parse(text);
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([^=:＝：]+)[=:＝：](.*)$/);
    if (!m) { console.warn(`読み取れない行を無視しました: ${line}`); continue; }
    const key = m[1].trim().replace(/^@/, '');
    const values = m[2].split(/[,、\s]+/).map((v) => v.trim().replace(/^@/, '')).filter(Boolean);
    out[key] = multi ? values : values[0] ?? '';
  }
  return out;
}
config.users = parseTable(process.env.DISCORD_USERS) ?? config.users ?? {};
config.reviewers = parseTable(process.env.DISCORD_REVIEWERS, true) ?? config.reviewers ?? {};
export const repo = process.env.GITHUB_REPOSITORY; // "owner/name"

export const COLOR = {
  gray: 0x6e7681, green: 0x2da44e, purple: 0x8250df,
  red: 0xcf222e, blue: 0x0969da, yellow: 0xbf8700,
};

export const cut = (s, n) => {
  s = (s ?? '').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

/** GitHubログイン → Discordメンション。未登録なら太字の名前。 */
export const mention = (login) =>
  config.users?.[login] ? `<@${config.users[login]}>` : `**${login}**`;

/** 実際に通知（ping）を飛ばす対象のDiscord ID一覧 */
export const pingIds = (logins) =>
  [...new Set(logins.map((l) => config.users?.[l]).filter(Boolean))];

export async function gh(path, init = {}) {
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'discord-notify-action',
    ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
    ...(init.body ? { 'content-type': 'application/json' } : {}),
  };
  const res = await fetch(`https://api.github.com${path}`, { ...init, headers });
  if (!res.ok) throw new Error(`GitHub API ${res.status} ${path}: ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

/** ページネーション付きGET（最大 maxPages × 100 件） */
export async function ghAll(path, maxPages = 5) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const items = await gh(`${path}${sep}per_page=100&page=${page}`);
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

/**
 * Discordへ投稿。ping に入れたIDだけ実際に通知が飛ぶ
 * （本文に <@id> があっても ping に無ければ表示だけで通知は鳴らない）。
 */
export async function post({ content, embeds, ping = [] }, url = process.env.DISCORD_WEBHOOK_URL) {
  const body = {
    content: content ? cut(content, 2000) : undefined,
    embeds,
    allowed_mentions: { parse: [], users: ping },
  };
  if (!url) {
    console.log('[dry-run] DISCORD_WEBHOOK_URL 未設定のため送信せず内容を表示します');
    console.log(JSON.stringify(body, null, 2));
    return;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 429) {
      const { retry_after = 1 } = await res.json().catch(() => ({}));
      await new Promise((r) => setTimeout(r, retry_after * 1000 + 100));
      continue;
    }
    if (!res.ok) throw new Error(`Discord ${res.status}: ${await res.text()}`);
    return;
  }
  throw new Error('Discord: レート制限で送信できませんでした');
}

/** 行単位で文字数上限に収める（リンクの途中で切れないように） */
export function fitLines(lines, max = 1024) {
  const out = [];
  let len = 0;
  for (const [i, l] of lines.entries()) {
    if (len + l.length + 1 > max - 20) {
      out.push(`…ほか ${lines.length - i} 件`);
      break;
    }
    out.push(l);
    len += l.length + 1;
  }
  return out.join('\n');
}
