import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { modelChangeReply, writeClaudeModel } from './claude-settings.ts';

let dir: string;
let file: string;
let savedDir: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'claude-settings-'));
  file = join(dir, 'settings.json');
  savedDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
});

afterEach(() => {
  if (savedDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedDir;
  rmSync(dir, { recursive: true, force: true });
});

describe('writeClaudeModel', () => {
  test('creates the file, and the directory, when there is none', () => {
    process.env.CLAUDE_CONFIG_DIR = join(dir, 'new');
    expect(writeClaudeModel('opus').ok).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, 'new', 'settings.json'), 'utf8'))).toEqual({ model: 'opus' });
  });

  test('changes only the model, keeping key order, indentation and file mode', () => {
    const before = '{\n    "permissions": {\n        "allow": ["Bash(ls *)"]\n    },\n    "model": "fable",\n    "hooks": {}\n}\n';
    writeFileSync(file, before);
    chmodSync(file, 0o640);
    expect(writeClaudeModel('opus').ok).toBe(true);
    const after = readFileSync(file, 'utf8');
    expect(JSON.parse(after)).toEqual({ ...JSON.parse(before), model: 'opus' });
    expect(Object.keys(JSON.parse(after))).toEqual(['permissions', 'model', 'hooks']);
    expect(after).toContain('\n    "model": "opus"');
    expect(statSync(file).mode & 0o777).toBe(0o640);
    expect(readdirSync(dir)).toEqual(['settings.json']);
  });

  test('null removes the model and nothing else; without a file it creates none', () => {
    expect(writeClaudeModel(null).ok).toBe(true);
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, '{"model":"opus","tui":"x"}');
    expect(writeClaudeModel(null).ok).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ tui: 'x' });
  });

  test('does not rewrite a file that already says so', () => {
    const before = '{"tui":"x",   "model":"opus"}';
    writeFileSync(file, before);
    expect(writeClaudeModel('opus').ok).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  test('leaves a file it cannot understand exactly as it is', () => {
    for (const before of ['{"permissions": {,}', '["opus"]', 'null']) {
      writeFileSync(file, before);
      const r = writeClaudeModel('opus');
      expect(r.ok).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe(before);
    }
  });

  test('writes through a symlink instead of replacing it', () => {
    const real = join(dir, 'dotfiles.json');
    writeFileSync(real, '{"tui":"x"}');
    symlinkSync(real, file);
    expect(writeClaudeModel('opus').ok).toBe(true);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, 'utf8'))).toEqual({ tui: 'x', model: 'opus' });
  });

  test('reports a dangling symlink instead of replacing it', () => {
    symlinkSync(join(dir, 'gone.json'), file);
    expect(writeClaudeModel('opus').ok).toBe(false);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
  });

  // root may write to anything, so there is nothing to refuse.
  test.skipIf(process.getuid?.() === 0)('reports a read-only file instead of replacing it', () => {
    writeFileSync(file, '{"tui":"x"}');
    chmodSync(file, 0o444);
    expect(writeClaudeModel('opus').ok).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('{"tui":"x"}');
  });
});

// In a child process: engine.ts opens ./data/app.db, which must not be ours.
describe('engine model setting', () => {
  function inEngine(body: string): any {
    const cwd = join(dir, 'relay');
    mkdirSync(cwd, { recursive: true });
    const engine = JSON.stringify(resolve(import.meta.dir, 'engine.ts'));
    const r = Bun.spawnSync(
      [
        process.execPath,
        '-e',
        `const e = await import(${engine});
         console.log(JSON.stringify(await (async () => { ${body} })()));`,
      ],
      { cwd, env: { ...process.env, CLAUDE_CONFIG_DIR: dir } }
    );
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return JSON.parse(r.stdout.toString());
  }

  const setModel = (model: string | null) =>
    inEngine(`const sync = e.setModel(${JSON.stringify(model)}); return { saved: e.getModel(), sync };`);

  test('accepts aliases and ids, and refuses what would break every run on the host', () => {
    const parse = (inputs: string[]) =>
      // undefined does not survive JSON
      inEngine(`return ${JSON.stringify(inputs)}.map((i) => { const m = e.parseModel(i); return m === undefined ? 'refused' : m; });`);
    expect(parse([' Opus ', 'opus[1m]', 'claude-opus-5-5', 'us.anthropic.claude-opus-5-5-v1:0'])).toEqual([
      'opus', 'opus[1m]', 'claude-opus-5-5', 'us.anthropic.claude-opus-5-5-v1:0',
    ]);
    expect(parse(['', 'default', 'Clear'])).toEqual([null, null, null]);
    expect(parse(['opus please', '-p', '--model', 'a\nb', 'x'.repeat(201)])).toEqual(Array(5).fill('refused'));
  });

  test('saves to the relay and to the settings file, and clears both', () => {
    expect(setModel('opus')).toMatchObject({ saved: 'opus', sync: { ok: true } });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ model: 'opus' });
    expect(setModel(null)).toMatchObject({ saved: null, sync: { ok: true } });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({});
  });

  test('still applies to chats when the settings file cannot be updated', () => {
    writeFileSync(file, 'not json');
    expect(setModel('sonnet')).toMatchObject({ saved: 'sonnet', sync: { ok: false } });
  });
});

describe('modelChangeReply', () => {
  const ok = { ok: true, path: '/h/.claude/settings.json' } as const;
  const failed = { ok: false, path: '/h/.claude/settings.json', error: 'EACCES' } as const;

  test('says what the change reaches', () => {
    expect(modelChangeReply('opus', ok)).toContain('background jobs and terminal sessions use it too');
    const partial = modelChangeReply('opus', failed);
    expect(partial).toContain('chats only');
    expect(partial).toContain('EACCES');
  });

  test('warns that clearing may mean Fable, but not when the file kept its model', () => {
    expect(modelChangeReply(null, ok)).toContain('may be Fable');
    expect(modelChangeReply(null, failed)).toContain('still applies');
    expect(modelChangeReply(null, failed)).not.toContain('Fable');
  });
});
