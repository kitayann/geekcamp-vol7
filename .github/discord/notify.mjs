// GitHubイベント（push / PR / レビュー / コメント）をDiscordへ通知する
import { readFileSync } from 'node:fs';
import { config, repo, COLOR, cut, mention, pingIds, gh, post } from './lib.mjs';

const event = process.env.GITHUB_EVENT_NAME;
const p = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
const repoName = p.repository?.name ?? repo;
const sender = p.sender?.login;
const author = (login, avatar) => ({
  name: login, icon_url: avatar, url: `https://github.com/${login}`,
});
const senderAuthor = () => author(sender, p.sender?.avatar_url);

/** PR作成者から担当レビュワーを決める（本人は除外） */
function reviewersFor(prAuthor) {
  const list = config.reviewers?.[prAuthor] ?? config.reviewers?.['*'] ?? [];
  return list.filter((l) => l !== prAuthor);
}

const handlers = {
  async push() {
    if (p.deleted || !p.commits?.length || !p.ref.startsWith('refs/heads/')) return;
    const branch = p.ref.slice('refs/heads/'.length);
    const allow = config.pushBranches ?? ['*'];
    if (!allow.includes('*') && !allow.includes(branch)) return;
    const lines = p.commits.slice(0, 10).map((c) =>
      `[\`${c.id.slice(0, 7)}\`](${c.url}) ${cut(c.message.split('\n')[0], 80)} — ${c.author?.username ?? c.author?.name}`);
    if (p.commits.length > 10) lines.push(`…ほか ${p.commits.length - 10} 件`);
    return {
      embeds: [{
        author: senderAuthor(),
        title: `[${repoName}:${branch}] ${p.commits.length} 件のコミット`,
        url: p.compare,
        description: cut(lines.join('\n'), 4000),
        color: COLOR.gray,
      }],
    };
  },

  async pull_request() {
    const pr = p.pull_request;
    const prAuthor = pr.user.login;
    const base = {
      author: senderAuthor(),
      url: pr.html_url,
      footer: { text: `${repoName} · ${pr.head.ref} → ${pr.base.ref}` },
    };
    const label = `#${pr.number} ${cut(pr.title, 200)}`;

    if (p.action === 'opened' || p.action === 'ready_for_review' || p.action === 'reopened') {
      if (pr.draft) {
        return { embeds: [{ ...base, title: `📝 ドラフトPR: ${label}`, description: cut(pr.body, 500), color: COLOR.gray }] };
      }
      const reviewers = reviewersFor(prAuthor);
      if (reviewers.length && config.autoRequestReviewers) {
        try {
          await gh(`/repos/${repo}/pulls/${pr.number}/requested_reviewers`, {
            method: 'POST', body: JSON.stringify({ reviewers }),
          });
        } catch (e) {
          console.warn(`レビュワーの自動設定に失敗（通知は続行）: ${e.message}`);
        }
      }
      const verb = { opened: '作成', ready_for_review: 'レビュー可能に', reopened: '再オープン' }[p.action];
      return {
        content: reviewers.length
          ? `${reviewers.map(mention).join(' ')} レビューをお願いします（作成者: ${mention(prAuthor)}）`
          : undefined,
        ping: pingIds(reviewers),
        embeds: [{ ...base, title: `🟢 PR ${verb}: ${label}`, description: cut(pr.body, 500), color: COLOR.green }],
      };
    }

    if (p.action === 'review_requested') {
      const who = p.requested_reviewer?.login;
      if (!who) {
        return { embeds: [{ ...base, title: `👀 チーム ${p.requested_team?.name} にレビュー依頼: ${label}`, color: COLOR.yellow }] };
      }
      return {
        content: `${mention(who)} レビュー依頼が届いています（作成者: ${mention(prAuthor)}）`,
        ping: pingIds([who]),
        embeds: [{ ...base, title: `👀 レビュー依頼: ${label}`, color: COLOR.yellow }],
      };
    }

    if (p.action === 'closed') {
      return pr.merged
        ? { embeds: [{ ...base, title: `🟣 マージ: ${label}`, description: `作成者: ${mention(prAuthor)} / マージ: ${mention(pr.merged_by?.login ?? sender)}`, color: COLOR.purple }] }
        : { embeds: [{ ...base, title: `🔴 クローズ（未マージ）: ${label}`, color: COLOR.red }] };
    }
  },

  async pull_request_review() {
    const { review, pull_request: pr } = p;
    const state = review.state.toLowerCase();
    // インラインコメントだけのレビューは pull_request_review_comment 側で通知される
    if (state === 'commented' && !review.body) return;
    if (state === 'dismissed') return;
    const prAuthor = pr.user.login;
    const self = review.user.login === prAuthor;
    const [title, color] = {
      approved: ['✅ 承認', COLOR.green],
      changes_requested: ['🔧 修正依頼', COLOR.red],
      commented: ['💬 レビューコメント', COLOR.blue],
    }[state] ?? [`レビュー (${state})`, COLOR.blue];
    return {
      content: self ? undefined : `${mention(prAuthor)} レビューが届きました`,
      ping: self ? [] : pingIds([prAuthor]),
      embeds: [{
        author: senderAuthor(),
        title: `${title}: #${pr.number} ${cut(pr.title, 200)}`,
        url: review.html_url,
        description: cut(review.body, 1000),
        color,
        footer: { text: repoName },
      }],
    };
  },

  async pull_request_review_comment() {
    const { comment, pull_request: pr } = p;
    return {
      embeds: [{
        author: senderAuthor(),
        title: `💬 コードへのコメント: #${pr.number} ${cut(pr.title, 200)}`,
        url: comment.html_url,
        description: `\`${comment.path}\`\n${cut(comment.body, 1000)}`,
        color: COLOR.blue,
        footer: { text: repoName },
      }],
    };
  },

  async issue_comment() {
    const { comment, issue } = p;
    const kind = issue.pull_request ? 'PR' : 'Issue';
    return {
      embeds: [{
        author: senderAuthor(),
        title: `💬 ${kind}へのコメント: #${issue.number} ${cut(issue.title, 200)}`,
        url: comment.html_url,
        description: cut(comment.body, 1000),
        color: COLOR.blue,
        footer: { text: repoName },
      }],
    };
  },

  async commit_comment() {
    const { comment } = p;
    return {
      embeds: [{
        author: senderAuthor(),
        title: `💬 コミットへのコメント: ${comment.commit_id.slice(0, 7)}`,
        url: comment.html_url,
        description: cut(comment.body, 1000),
        color: COLOR.blue,
        footer: { text: repoName },
      }],
    };
  },
};

if (config.ignoreBots && p.sender?.type === 'Bot') {
  console.log(`Botによるイベントのためスキップ: ${sender}`);
} else {
  const message = await handlers[event]?.();
  if (message) await post(message);
  else console.log(`通知対象外: ${event}${p.action ? '.' + p.action : ''}`);
}
