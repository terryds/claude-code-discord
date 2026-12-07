// Self-update: check git for new commits and run bin/safe-update-relay from
// the dashboard or the /update Discord command.
//
// The script is spawned fully detached (setsid + nohup) because it restarts
// this very process via pm2 mid-flight — a child tied to our lifetime would
// be killed halfway through. Outcome reporting flows through
// data/update-state.json, which the script writes and we read back after the
// restart.

import { resolve } from 'node:path';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const REPO_DIR = resolve(import.meta.dir, '..');
const SCRIPT = resolve(REPO_DIR, 'bin/safe-update-relay');
const STATE_FILE = resolve(REPO_DIR, 'data/update-state.json');

// A "running" state older than this is a crashed/killed updater, not a live one.
const RUNNING_STALE_MS = 10 * 60 * 1000;

export type UpdateState = {
  phase: 'running' | 'failed' | 'success';
  step?: string;
  detail?: string;
  old?: string;
  new?: string;
  ts: number;
};

export type CommitInfo = { sha: string; subject: string; date?: string };

function git(args: string[]): string | null {
  const r = Bun.spawnSync(['git', ...args], { cwd: REPO_DIR });
  if (r.exitCode !== 0) return null;
  return r.stdout.toString().trim();
}

export function readUpdateState(): UpdateState | null {
  try {
    const raw = readFileSync(STATE_FILE, 'utf8');
    const s = JSON.parse(raw) as UpdateState;
    return typeof s.ts === 'number' && typeof s.phase === 'string' ? s : null;
  } catch {
    return null;
  }
}

function writeUpdateState(state: UpdateState): void {
  try {
    mkdirSync(resolve(REPO_DIR, 'data'), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(state));
  } catch {
    // best-effort — the script will overwrite it anyway
  }
}

export function isUpdateRunning(): boolean {
  const s = readUpdateState();
  return s?.phase === 'running' && Date.now() - s.ts < RUNNING_STALE_MS;
}

export function currentVersion(): CommitInfo | null {
  const line = git(['log', '-1', '--format=%h\t%s\t%cI']);
  if (!line) return null;
  const [sha, subject, date] = line.split('\t');
  return { sha, subject, date };
}

/** Is this process managed by pm2? (pm2 injects pm_id into the env.) */
export function isPm2Managed(): boolean {
  return process.env.pm_id !== undefined;
}

export function updateInfo(): {
  current: CommitInfo | null;
  managed: boolean;
  running: boolean;
  state: UpdateState | null;
} {
  return {
    current: currentVersion(),
    managed: isPm2Managed(),
    running: isUpdateRunning(),
    state: readUpdateState(),
  };
}

export type UpdateCheckResult =
  | {
      ok: true;
      behind: number;
      /** The newest commits we are missing (up to 10, newest first). */
      commits: CommitInfo[];
      /** Short sha of the upstream head — identifies "this update". */
      latest: string | null;
    }
  | { ok: false; error: string };

const FETCH_TIMEOUT_MS = 30_000;

/** One git call that does not block the server while it runs. */
async function gitAsync(
  args: string[],
  cwd: string,
  timeout?: number
): Promise<{ ok: boolean; out: string; err: string }> {
  try {
    const p = Bun.spawn(['git', ...args], {
      cwd,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      // Never sit waiting for a credential prompt nobody will answer.
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      ...(timeout ? { timeout } : {}),
    });
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    if (code !== 0 && p.signalCode) return { ok: false, out: '', err: 'timed out' };
    return { ok: code === 0, out: out.trim(), err: err.trim() };
  } catch (e) {
    return { ok: false, out: '', err: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * git fetch + how far behind upstream we are. A network call, so it runs
 * without blocking the server (the update watcher calls it on a timer) and
 * gives up after 30 s. `cwd` is the checkout to look at — the relay's own.
 */
export async function checkForUpdates(cwd: string = REPO_DIR): Promise<UpdateCheckResult> {
  const fetch = await gitAsync(['fetch', '--quiet'], cwd, FETCH_TIMEOUT_MS);
  if (!fetch.ok) return { ok: false, error: `git fetch failed: ${fetch.err || 'unknown error'}` };
  const tracked = await gitAsync(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], cwd);
  const upstream = (tracked.ok && tracked.out) || 'origin/main';
  const count = await gitAsync(['rev-list', '--count', `HEAD..${upstream}`], cwd);
  if (!count.ok) return { ok: false, error: `Cannot compare against ${upstream}.` };
  const behind = Number(count.out) || 0;
  const commits: CommitInfo[] = [];
  let latest: string | null = null;
  if (behind > 0) {
    const log = await gitAsync(['log', `HEAD..${upstream}`, '--format=%h\t%s', '-n', '10'], cwd);
    for (const line of log.out.split('\n').filter(Boolean)) {
      const [sha, ...subject] = line.split('\t');
      commits.push({ sha: sha!, subject: subject.join('\t') });
    }
    const head = await gitAsync(['rev-parse', '--short', upstream], cwd);
    latest = head.ok && head.out ? head.out : (commits[0]?.sha ?? null);
  }
  return { ok: true, behind, commits, latest };
}

/** Kick off bin/safe-update-relay, detached so it survives the pm2 restart. */
export function startUpdate(): { ok: true } | { ok: false; error: string } {
  if (isUpdateRunning()) return { ok: false, error: 'An update is already in progress.' };
  if (!existsSync(SCRIPT)) return { ok: false, error: 'bin/safe-update-relay not found.' };
  if (!isPm2Managed()) {
    return {
      ok: false,
      error: 'The relay is not running under pm2 — update manually (git pull && bun run build).',
    };
  }
  // Claim the lock immediately so a double-click can't race two updaters
  // (the script overwrites this with its own progress).
  writeUpdateState({ phase: 'running', step: 'starting', ts: Date.now() });
  // 2s delay gives our HTTP response time to reach the client before the
  // restart tears the server down.
  const r = Bun.spawnSync([
    'bash',
    '-c',
    `setsid nohup "${SCRIPT}" 2 >/dev/null 2>&1 < /dev/null &`,
  ]);
  if (r.exitCode !== 0) {
    writeUpdateState({ phase: 'failed', step: 'spawn', detail: r.stderr.toString().trim(), ts: Date.now() });
    return { ok: false, error: 'Failed to launch the updater.' };
  }
  return { ok: true };
}
