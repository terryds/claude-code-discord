/**
 * Tells the owner when a newer version of the relay is available.
 *
 * Until now the relay only looked for updates when asked (the dashboard's
 * "Check for updates", or `/update` itself), so a host could sit weeks behind
 * without anyone noticing. Every 6 hours this fetches the repo, and if the
 * checkout is behind it DMs the owner what is new and how to apply it.
 *
 * It only ever *tells*: updating restarts the relay, and when that happens
 * stays the owner's call.
 *
 * One notice per version: the upstream head that was announced is remembered,
 * and nothing is sent again until upstream moves past it — or the notice
 * could not be delivered, in which case the next check retries.
 *
 * No imports from db.ts / discord.ts — everything arrives through `deps`
 * (wired in index.ts), so the tests run it without a database or Discord.
 */
import type { CommitInfo, UpdateCheckResult } from './updater.ts';

export const UPDATE_CHECK_MS = 6 * 60 * 60 * 1000;
/** First check shortly after boot, once the gateway had time to connect. */
export const UPDATE_FIRST_CHECK_MS = 90_000;

const MAX_LISTED = 5;

export type UpdateWatchDeps = {
  /** The dashboard switch ("DM me when an update is available"). */
  enabled(): boolean;
  /** Running under pm2 — the only setup `/update` works in. */
  managed(): boolean;
  /** An update is being applied right now. */
  updateRunning(): boolean;
  check(): Promise<UpdateCheckResult>;
  /** Short sha the relay is running. */
  currentSha(): string | null;
  /** The upstream head the owner was last told about. */
  announced(): string | null;
  setAnnounced(sha: string): void;
  dashboardUrl(): string | null;
  /** DM the owner. `null`: there is no owner to tell yet. */
  send(text: string, context: string): Promise<{ ok: boolean; error?: string } | null>;
};

export type UpdateWatchOutcome =
  | 'off'
  | 'unmanaged'
  | 'updating'
  | 'check-failed'
  | 'up-to-date'
  | 'already-announced'
  | 'no-owner'
  | 'send-failed'
  | 'announced';

const isMerge = (c: CommitInfo) => /^Merge (pull request|branch|remote-tracking branch) /.test(c.subject);

/** A commit subject as one safe line of a Discord list. */
function subjectLine(subject: string): string {
  const s = subject.replace(/[`\r\n]/g, ' ').replace(/@/g, '@​').trim();
  return s.length > 90 ? `${s.slice(0, 89)}…` : s;
}

export function updateNoticeMarkdown(opts: {
  behind: number;
  commits: CommitInfo[];
  currentSha: string | null;
  dashboardUrl: string | null;
}): string {
  const { behind, currentSha, dashboardUrl } = opts;
  // "Merge pull request #9 from …" says nothing; the commits it brought do.
  const meaningful = opts.commits.filter((c) => !isMerge(c));
  const listed = (meaningful.length > 0 ? meaningful : opts.commits).slice(0, MAX_LISTED);
  const lines = [
    `⬆️ **A relay update is available** — ${behind} commit${behind === 1 ? '' : 's'} behind` +
      (currentSha ? ` (running \`${currentSha}\`).` : '.'),
  ];
  if (listed.length > 0) {
    lines.push("What's new:");
    for (const c of listed) lines.push(`- \`${c.sha}\` ${subjectLine(c.subject)}`);
    // More than fits here, or more than the check looked at.
    if (meaningful.length > listed.length || behind > opts.commits.length) lines.push('- …and more');
  }
  lines.push(
    'Send `/update` here to pull, rebuild and restart — about a minute, and I tell you when it is done.' +
      (dashboardUrl ? ` Or use **Update now** on the dashboard:\n${dashboardUrl}` : '')
  );
  lines.push('*You get this once per new version; switch it off under Updates on the dashboard.*');
  return lines.join('\n');
}

/** One check. Says what it did, for the log and the tests. */
export async function checkAndAnnounce(deps: UpdateWatchDeps): Promise<UpdateWatchOutcome> {
  if (!deps.enabled()) return 'off';
  // Without pm2 `/update` refuses to run; a notice telling the owner to send
  // it would be a dead end (and a dev checkout would nag its developer).
  if (!deps.managed()) return 'unmanaged';
  if (deps.updateRunning()) return 'updating';

  const r = await deps.check();
  if (!r.ok) return 'check-failed';
  if (r.behind === 0 || !r.latest) return 'up-to-date';
  if (deps.announced() === r.latest) return 'already-announced';

  const currentSha = deps.currentSha();
  const text = updateNoticeMarkdown({
    behind: r.behind,
    commits: r.commits,
    currentSha,
    dashboardUrl: deps.dashboardUrl(),
  });
  const sent = await deps.send(
    text,
    `A newer version of the relay is available (${r.behind} commit${r.behind === 1 ? '' : 's'} behind, latest ${r.latest}` +
      `${currentSha ? `, running ${currentSha}` : ''}); the user was told they can send /update to apply it.`
  );
  if (sent === null) return 'no-owner';
  if (!sent.ok) return 'send-failed';
  // Only now: an undelivered notice must be tried again at the next check.
  deps.setAnnounced(r.latest);
  return 'announced';
}
