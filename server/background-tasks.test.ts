import { describe, expect, test } from 'bun:test';
import { formatBackgroundTasksContext, parseTaskList, type BgTask } from './background-tasks.ts';

const NOW = 1_800_000_000_000;
const nowSec = NOW / 1000;

function t(over: Partial<BgTask>): BgTask {
  return {
    name: 'render',
    state: 'running',
    command: 'bash render.sh ep12',
    channel: null,
    started_at: nowSec - 840,
    ended_at: null,
    seconds: 840,
    exit_code: null,
    signal: null,
    notify_failed: false,
    in_place: [],
    changed: [],
    ...over,
  };
}

describe('parseTaskList', () => {
  test('reads bin/bg list --json', () => {
    const tasks = parseTaskList(
      JSON.stringify([
        {
          name: 'render', state: 'running', pid: 4242, command: 'bash render.sh', cwd: '/srv/video',
          channel: '123', quiet: false, started_at: 1700000000, ended_at: null, seconds: 12,
          exit_code: null, signal: null, note: null, notify_failed: false,
          in_place: ['/srv/video/render.sh'], frozen: [], changed: [], log: '/x/log',
        },
      ])
    );
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ name: 'render', state: 'running', channel: '123', in_place: ['/srv/video/render.sh'] });
  });

  test('drops malformed entries instead of throwing', () => {
    expect(parseTaskList('not json')).toEqual([]);
    expect(parseTaskList('{"name":"x"}')).toEqual([]);
    expect(
      parseTaskList(JSON.stringify([null, 3, { name: 'a' }, { name: 'b', state: 'exploded', started_at: 1 }, { name: 'c', state: 'failed', started_at: 1 }]))
        .map((x) => x.name)
    ).toEqual(['c']);
  });
});

describe('formatBackgroundTasksContext', () => {
  test('says nothing when nothing is running and every outcome was delivered', () => {
    expect(formatBackgroundTasksContext([], '1', NOW)).toBeNull();
    expect(
      formatBackgroundTasksContext(
        [
          t({ state: 'succeeded', ended_at: nowSec - 60 }),
          t({ name: 'old', state: 'failed', exit_code: 2, ended_at: nowSec - 60 }),
          t({ name: 'gone', state: 'stopped', ended_at: nowSec - 60 }),
        ],
        '1',
        NOW
      )
    ).toBeNull();
  });

  test('lists running tasks with age, destination and command, and how to manage them', () => {
    const c = formatBackgroundTasksContext(
      [t({}), t({ name: 'upload', channel: '555', seconds: 75, command: 'rclone copy out remote:' })],
      '555',
      NOW
    )!;
    expect(c.startsWith('(Background tasks on this host')).toBe(true);
    expect(c.endsWith(')')).toBe(true);
    expect(c).toContain("  - render — running for 14m 0s, reports to the owner's DM when it ends — bash render.sh ep12");
    expect(c).toContain('  - upload — running for 1m 15s, reports to this conversation when it ends — rclone copy out remote:');
    expect(c).toContain('bin/bg (status | logs | stop | restart <name>');
    expect(c).toContain('Never use pkill/killall');
  });

  test('names another conversation by channel id', () => {
    expect(formatBackgroundTasksContext([t({ channel: '777' })], '555', NOW)).toContain('reports to channel 777');
  });

  test('warns about a script that runs in place, and about an edited frozen one', () => {
    const c = formatBackgroundTasksContext(
      [t({ in_place: ['/srv/video/render.sh'], changed: ['/srv/video/lib.sh'] })],
      '1',
      NOW
    )!;
    expect(c).toContain('executes /srv/video/render.sh from the original file: do not edit it while this task runs');
    expect(c).toContain('/srv/video/lib.sh was edited after it started');
  });

  test('surfaces an outcome that never reached Discord, for a day', () => {
    const failed = t({ name: 'nightly', state: 'failed', exit_code: 137, signal: 'KILL', ended_at: nowSec - 3 * 3600, notify_failed: true });
    const c = formatBackgroundTasksContext([failed], '1', NOW)!;
    expect(c).toContain('nightly — FAILED (exit 137, SIGKILL) 3h 0m ago, and that outcome could NOT be delivered to Discord');
    expect(c).toContain('bin/bg status nightly');

    const lost = t({ name: 'ghost', state: 'lost', ended_at: nowSec - 60, notify_failed: true });
    expect(formatBackgroundTasksContext([lost], '1', NOW)).toContain('ghost — DIED without a result');

    const stale = { ...failed, ended_at: nowSec - 25 * 3600 };
    expect(formatBackgroundTasksContext([stale], '1', NOW)).toBeNull();
  });

  test('caps the list and keeps the command on one line', () => {
    const many = Array.from({ length: 11 }, (_, i) => t({ name: `task-${i}`, command: `echo a\necho ${'x'.repeat(200)}` }));
    const c = formatBackgroundTasksContext(many, '1', NOW)!;
    expect(c).toContain('task-7');
    expect(c).not.toContain('task-8');
    expect(c).toContain('…and 3 more (bin/bg list)');
    const line = c.split('\n').find((l) => l.includes('task-0'))!;
    expect(line).toContain('echo a echo x');
    expect(line.length).toBeLessThan(200);
  });
});
