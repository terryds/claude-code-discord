// Update notices: when the owner is told about a new version, when not, and
// that the check underneath really reads a git checkout.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkAndAnnounce, updateNoticeMarkdown, type UpdateWatchDeps } from './update-watch.ts';
import { checkForUpdates, type UpdateCheckResult } from './updater.ts';

const BEHIND_2: UpdateCheckResult = {
  ok: true,
  behind: 3,
  latest: 'ccc3333',
  commits: [
    { sha: 'ccc3333', subject: 'Merge pull request #9 from terryds/notify-send-files' },
    { sha: 'bbb2222', subject: 'bin/notify --file: post files with a message' },
    { sha: 'aaa1111', subject: 'Dashboard: replace the bot token' },
  ],
};

function setup(over: Partial<UpdateWatchDeps> = {}, check: UpdateCheckResult = BEHIND_2) {
  const state = { announced: null as string | null, checks: 0 };
  const sent: Array<{ text: string; context: string }> = [];
  const deps: UpdateWatchDeps = {
    enabled: () => true,
    managed: () => true,
    updateRunning: () => false,
    check: async () => {
      state.checks++;
      return check;
    },
    currentSha: () => '9e9baa5',
    announced: () => state.announced,
    setAnnounced: (sha) => void (state.announced = sha),
    dashboardUrl: () => 'http://relay.example.com:8100',
    send: async (text, context) => {
      sent.push({ text, context });
      return { ok: true };
    },
    ...over,
  };
  return { deps, state, sent };
}

describe('checkAndAnnounce', () => {
  test('behind: the owner gets one DM saying what is new and to send /update', async () => {
    const t = setup();
    expect(await checkAndAnnounce(t.deps)).toBe('announced');

    expect(t.sent).toHaveLength(1);
    const { text, context } = t.sent[0]!;
    expect(text).toContain('A relay update is available');
    expect(text).toContain('3 commits behind (running `9e9baa5`)');
    expect(text).toContain('- `bbb2222` bin/notify --file: post files with a message');
    expect(text).toContain('Send `/update` here');
    expect(text).toContain('http://relay.example.com:8100');
    expect(context).toContain('send /update');
    expect(t.state.announced).toBe('ccc3333');
  });

  test('the same version is announced once, however often it is checked', async () => {
    const t = setup();
    await checkAndAnnounce(t.deps);
    expect(await checkAndAnnounce(t.deps)).toBe('already-announced');
    expect(await checkAndAnnounce(t.deps)).toBe('already-announced');
    expect(t.sent).toHaveLength(1);
  });

  test('a newer version than the one announced is announced again', async () => {
    const t = setup();
    await checkAndAnnounce(t.deps);
    t.deps.check = async () => ({ ...BEHIND_2, behind: 4, latest: 'ddd4444' });
    expect(await checkAndAnnounce(t.deps)).toBe('announced');
    expect(t.sent).toHaveLength(2);
    expect(t.state.announced).toBe('ddd4444');
  });

  test('up to date: silent', async () => {
    const t = setup({}, { ok: true, behind: 0, commits: [], latest: null });
    expect(await checkAndAnnounce(t.deps)).toBe('up-to-date');
    expect(t.sent).toEqual([]);
  });

  test('a notice that could not be delivered is tried again at the next check', async () => {
    const t = setup({ send: async () => ({ ok: false, error: 'Discord 500' }) });
    expect(await checkAndAnnounce(t.deps)).toBe('send-failed');
    expect(t.state.announced).toBeNull();

    const sent: string[] = [];
    t.deps.send = async (text) => {
      sent.push(text);
      return { ok: true };
    };
    expect(await checkAndAnnounce(t.deps)).toBe('announced');
    expect(sent).toHaveLength(1);
  });

  test('no owner linked yet: nothing is recorded, so they hear once they are', async () => {
    const t = setup({ send: async () => null });
    expect(await checkAndAnnounce(t.deps)).toBe('no-owner');
    expect(t.state.announced).toBeNull();
  });

  test('switched off, not under pm2, or mid-update: no check at all', async () => {
    for (const [over, outcome] of [
      [{ enabled: () => false }, 'off'],
      [{ managed: () => false }, 'unmanaged'],
      [{ updateRunning: () => true }, 'updating'],
    ] as const) {
      const t = setup(over);
      expect(await checkAndAnnounce(t.deps)).toBe(outcome);
      expect(t.state.checks).toBe(0);
      expect(t.sent).toEqual([]);
    }
  });

  test('a failed check (no network) is silent', async () => {
    const t = setup({}, { ok: false, error: 'git fetch failed: timed out' });
    expect(await checkAndAnnounce(t.deps)).toBe('check-failed');
    expect(t.sent).toEqual([]);
  });
});

describe('updateNoticeMarkdown', () => {
  const base = { currentSha: 'abc1234', dashboardUrl: null };

  test('leaves merge commits out of the list, but not when they are all there is', () => {
    const text = updateNoticeMarkdown({ ...base, behind: 3, commits: BEHIND_2.commits });
    expect(text).not.toContain('Merge pull request');
    expect(text).not.toContain('…and more');

    const onlyMerge = updateNoticeMarkdown({ ...base, behind: 1, commits: [BEHIND_2.commits[0]!] });
    expect(onlyMerge).toContain('1 commit behind');
    expect(onlyMerge).toContain('Merge pull request #9');
  });

  test('lists five and says there is more', () => {
    const commits = Array.from({ length: 10 }, (_, i) => ({ sha: `sha${i}`, subject: `change ${i}` }));
    const text = updateNoticeMarkdown({ ...base, behind: 14, commits });
    expect(text.match(/^- `sha/gm)).toHaveLength(5);
    expect(text).toContain('- …and more');
  });

  test('a commit subject cannot ping anyone or break the formatting', () => {
    const text = updateNoticeMarkdown({
      ...base,
      behind: 1,
      commits: [{ sha: 'abc', subject: 'fix `x` for @everyone\nsecond line' }],
    });
    expect(text).not.toContain('@everyone');
    expect(text).toContain('- `abc` fix  x  for @​everyone second line');
  });

  test('works without a dashboard URL', () => {
    const text = updateNoticeMarkdown({ ...base, behind: 1, commits: [] });
    expect(text).toContain('Send `/update` here');
    expect(text).not.toContain('dashboard:\n');
  });
});

describe('checkForUpdates (against real git checkouts)', () => {
  let root: string;
  const git = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(
      ['git', '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
      { cwd, stdout: 'pipe', stderr: 'pipe' }
    );
    if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
    return r.stdout.toString().trim();
  };
  const commit = (cwd: string, subject: string) => {
    writeFileSync(join(cwd, 'file.txt'), `${subject}\n`);
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-q', '-m', subject);
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'update-watch-')));
    git(root, 'init', '-q', '-b', 'main', 'origin');
    commit(join(root, 'origin'), 'first');
    git(root, 'clone', '-q', 'origin', 'host');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test('up to date', async () => {
    expect(await checkForUpdates(join(root, 'host'))).toEqual({ ok: true, behind: 0, commits: [], latest: null });
  });

  test('behind: counts and lists the missing commits, newest first, and names the upstream head', async () => {
    commit(join(root, 'origin'), 'second\twith a tab');
    commit(join(root, 'origin'), 'third');
    const head = git(join(root, 'origin'), 'rev-parse', '--short', 'HEAD');

    const r = await checkForUpdates(join(root, 'host'));
    expect(r).toMatchObject({ ok: true, behind: 2, latest: head });
    expect(r.ok && r.commits.map((c) => c.subject)).toEqual(['third', 'second\twith a tab']);
    expect(r.ok && r.commits[0]!.sha).toBe(head);
  });

  test('an unreachable remote is an error, not "up to date"', async () => {
    git(join(root, 'host'), 'remote', 'set-url', 'origin', join(root, 'gone'));
    const r = await checkForUpdates(join(root, 'host'));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain('git fetch failed');
  });
});
