// End-to-end tests for bin/notify (and bin/discord's --file hand-off): the
// real script, run against a fake Discord API and a throwaway settings DB.
//
// The fake parses each upload the way a server does — multipart form, then
// payload_json as JSON — because the bug that started this was on the wire: a
// message with a semicolon in it, passed to `curl -F`, arrived as truncated
// JSON, Discord answered 400, and the caller dropped the answer.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const NOTIFY = resolve(import.meta.dir, '../bin/notify');
const DISCORD = resolve(import.meta.dir, '../bin/discord');

const DM = '5550001'; // the owner's DM channel
const CHANNEL = '7770001';
const THREAD = '7770002';
const GONE = '4040404'; // a channel id Discord does not know

type Upload = { name: string; size: number; sha: string };
type Post = { channel: string; content: string | null; files: Upload[]; multipart: boolean };

let root: string;
let server: ReturnType<typeof Bun.serve>;
let posts: Post[];
let relayed: Array<{ text: string; channel_id?: string }>;
let lookups: number;
/** Knobs of the fake, reset for every test. */
let fake: { fileLimit: number; relayUp: boolean; rateLimits: number; stallUploadsMs: number };

const sha = (b: Uint8Array | Buffer) => createHash('sha256').update(b).digest('hex');
const discordError = (status: number, message: string, code: number) =>
  Response.json({ message, code }, { status });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'notify-test-')));
  mkdirSync(join(root, 'data'));
  mkdirSync(join(root, 'files'));
  posts = [];
  relayed = [];
  lookups = 0;
  fake = { fileLimit: 10 * 1024 * 1024, relayUp: false, rateLimits: 0, stallUploadsMs: 0 };

  const db = new Database(join(root, 'data', 'app.db'));
  db.run('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.run(`CREATE TABLE message_log (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL,
    direction TEXT NOT NULL, text TEXT NOT NULL, session_id TEXT, ok INTEGER NOT NULL DEFAULT 1, error TEXT)`);
  db.run("INSERT INTO settings VALUES ('discord_bot_token', 'test-token'), ('discord_dm_channel_id', ?)", [DM]);
  db.close();

  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);

      // The relay's notification gateway.
      if (url.pathname === '/api/notify') {
        if (!fake.relayUp) return new Response('down', { status: 503 });
        relayed.push((await req.json()) as { text: string; channel_id?: string });
        return Response.json({ ok: true });
      }

      if (req.headers.get('authorization') !== 'Bot test-token') return discordError(401, '401: Unauthorized', 0);
      const m = url.pathname.match(/^\/api\/v10\/channels\/(\d+)(\/messages)?$/);
      if (!m) return discordError(404, '404: Not Found', 0);
      const channel = m[1]!;
      if (channel === GONE) return discordError(404, 'Unknown Channel', 10003);

      if (!m[2]) {
        lookups++;
        return Response.json({ id: channel, type: channel === DM ? 1 : channel === THREAD ? 11 : 0 });
      }
      if (req.method !== 'POST') return discordError(405, '405: Method Not Allowed', 0);
      if (fake.rateLimits > 0) {
        fake.rateLimits--;
        return Response.json({ message: 'You are being rate limited.', retry_after: 0.05, global: false }, { status: 429 });
      }

      const post: Post = { channel, content: null, files: [], multipart: false };
      if ((req.headers.get('content-type') ?? '').startsWith('multipart/form-data')) {
        post.multipart = true;
        if (fake.stallUploadsMs) await Bun.sleep(fake.stallUploadsMs);
        const form = await req.formData();
        let payload: { content?: string };
        try {
          payload = JSON.parse(String(form.get('payload_json')));
        } catch {
          return discordError(400, 'payload_json is not valid JSON', 50109);
        }
        post.content = payload.content ?? null;
        for (const [key, value] of form.entries() as Iterable<[string, string | File]>) {
          if (!key.startsWith('files[') || typeof value === 'string') continue;
          const bytes = new Uint8Array(await value.arrayBuffer());
          if (bytes.length > fake.fileLimit) return discordError(413, 'Request entity too large', 40005);
          post.files.push({ name: value.name, size: bytes.length, sha: sha(bytes) });
        }
      } else {
        post.content = ((await req.json()) as { content?: string }).content ?? null;
      }
      if (!post.content && post.files.length === 0) return discordError(400, 'Cannot send an empty message', 50006);
      posts.push(post);
      return Response.json({ id: String(9000 + posts.length), channel_id: channel });
    },
  });
});

afterEach(() => {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

/** Run a bin/ script. Async: the fake API lives in this process, so a
 *  blocking spawn would never get an answer. */
async function run(script: string, args: string[], stdin?: string, extraEnv: Record<string, string> = {}) {
  const base = `http://127.0.0.1:${server.port}`;
  const p = Bun.spawn([script, ...args], {
    cwd: join(root, 'files'),
    env: {
      ...(process.env as Record<string, string>),
      RELAY_DB: join(root, 'data', 'app.db'),
      DISCORD_API: `${base}/api/v10`,
      RELAY_URL: base, // never the real relay of the machine running the tests
      ...extraEnv,
    },
    stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}
const notify = (args: string[], stdin?: string, extraEnv?: Record<string, string>) =>
  run(NOTIFY, args, stdin, extraEnv);

/** A file of random bytes under the test's files/ dir. */
function makeFile(name: string, size = 2048): { path: string; upload: Upload } {
  const bytes = randomBytes(size);
  const path = join(root, 'files', name);
  writeFileSync(path, bytes);
  return { path, upload: { name, size, sha: sha(bytes) } };
}

function rows<T>(sql: string): T[] {
  const db = new Database(join(root, 'data', 'app.db'), { readonly: true });
  try {
    return db.query(sql).all() as T[];
  } finally {
    db.close();
  }
}

describe('a message with a file', () => {
  test('control: the hand-rolled upload this replaces really does break on a semicolon', async () => {
    const f = makeFile('ep12.mp4');
    const payload = JSON.stringify({ content: 'Episode 12 is rendered; enjoy' });
    const p = Bun.spawn(
      ['curl', '-s', '-o', '/dev/null', '-w', '%{http_code}', '-H', 'Authorization: Bot test-token',
        '-F', `payload_json=${payload}`, '-F', `files[0]=@${f.path}`,
        `http://127.0.0.1:${server.port}/api/v10/channels/${CHANNEL}/messages`],
      { stdout: 'pipe', stderr: 'ignore' }
    );
    expect(await new Response(p.stdout).text()).toBe('400');
    expect(posts).toEqual([]);
  });

  test('arrives as one message, whatever the text contains', async () => {
    // The incident: `;` ended the curl -F value, the JSON arrived cut off.
    const text = [
      'Episode 12 is rendered; 2:31 long, 48 MB; "final" cut.',
      "It's here: <https://example.com/a?b=1&c=2>, see @notes; type=text/plain",
      'back\\slash, $HOME, `code`, <@123>, 100% — ünïcödé ✅',
    ].join('\n');
    const f = makeFile('ep12.mp4');
    const r = await notify(['--channel', CHANNEL, '--file', f.path, text]);

    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(posts).toEqual([{ channel: CHANNEL, content: text, files: [f.upload], multipart: true }]);
    expect(r.out).toContain('sent ep12.mp4 (2 KB) to channel 7770001 (message 9001)');
  });

  test('survives a file name that curl -F would misread', async () => {
    const f = makeFile('final cut; v2, "director\'s".mp4');
    const r = await notify(['--channel', CHANNEL, '--file', f.path, 'here']);

    expect(r.code).toBe(0);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.files).toEqual([{ ...f.upload, name: 'final cut; v2, _director\'s_.mp4' }]);
  });

  test('takes the message from stdin, a relative path, and defaults to the owner DM', async () => {
    const f = makeFile('chart.png');
    const r = await notify(['--file', 'chart.png'], 'weekly numbers; up 4%\n');

    expect(r.code).toBe(0);
    expect(posts).toEqual([{ channel: DM, content: 'weekly numbers; up 4%', files: [f.upload], multipart: true }]);
    expect(r.out).toContain("to the owner's DM");
  });

  test('needs no message at all', async () => {
    const f = makeFile('chart.png');
    const r = await notify(['--channel', CHANNEL, '--file', f.path]);

    expect(r.code).toBe(0);
    expect(posts).toEqual([{ channel: CHANNEL, content: null, files: [f.upload], multipart: true }]);
  });

  test('sends several files together, in groups of ten', async () => {
    const files = Array.from({ length: 11 }, (_, i) => makeFile(`shot-${i}.png`, 64));
    const r = await notify(['--channel', CHANNEL, ...files.flatMap((f) => ['--file', f.path]), 'all shots']);

    expect(r.code).toBe(0);
    expect(posts).toEqual([
      { channel: CHANNEL, content: 'all shots', files: files.slice(0, 10).map((f) => f.upload), multipart: true },
      { channel: CHANNEL, content: null, files: [files[10]!.upload], multipart: true },
    ]);
  });

  test('puts a message too long for one Discord message after the file', async () => {
    const text = 'x'.repeat(2500);
    const f = makeFile('log.txt');
    const r = await notify(['--channel', CHANNEL, '--file', f.path, text]);

    expect(r.code).toBe(0);
    expect(posts.map((p) => [p.content?.length ?? 0, p.files.length])).toEqual([[0, 1], [1900, 0], [600, 0]]);
  });

  test('retries an upload Discord rate-limited', async () => {
    fake.rateLimits = 2;
    const f = makeFile('ep12.mp4');
    const r = await notify(['--channel', CHANNEL, '--file', f.path, 'done']);

    expect(r.code).toBe(0);
    expect(posts).toEqual([{ channel: CHANNEL, content: 'done', files: [f.upload], multipart: true }]);
  });

  test('is recorded for the dashboard and for the agent\'s next turn in that conversation', async () => {
    const f = makeFile('ep12.mp4');
    await notify(['--channel', THREAD, '--file', f.path, "it's done; enjoy"]);

    const text = "it's done; enjoy\n[attached: ep12.mp4 (2 KB)]";
    expect(rows<{ text: string }>('SELECT text FROM message_log')).toEqual([{ text: `[notify] ${text}` }]);
    expect(rows('SELECT source, text, session_key FROM pending_context')).toEqual([
      { source: 'notify', text, session_key: `claude_session_id:thread:${THREAD}` },
    ]);
  });

  test('--dry-run prints the request and sends nothing', async () => {
    const f = makeFile('ep12.mp4');
    const r = await notify(['--channel', CHANNEL, '--dry-run', '--file', f.path, 'done; really']);

    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ content: 'done; really', files: [f.path] });
    expect(posts).toEqual([]);
    expect(rows('SELECT * FROM message_log')).toEqual([]);
  });
});

describe('when a file cannot be attached, the message still arrives', () => {
  test('too large for Discord: text + a warning with the path, exit 3', async () => {
    fake.fileLimit = 1000;
    const f = makeFile('ep12.mp4', 5000);
    const r = await notify(['--channel', CHANNEL, '--file', f.path, 'Episode 12 is rendered; enjoy']);

    expect(r.code).toBe(3);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.files).toEqual([]);
    expect(posts[0]!.content).toStartWith('Episode 12 is rendered; enjoy\n\n⚠️ **1 file(s) could not be attached**');
    expect(posts[0]!.content).toContain(`\`${f.path}\``);
    expect(posts[0]!.content).toContain('Request entity too large (HTTP 413, Discord code 40005)');
    expect(posts[0]!.content).toContain('about 20 MB per file');
    expect(r.err).toContain(`NOT attached: ${f.path}`);
  });

  test('a missing file and an empty one', async () => {
    writeFileSync(join(root, 'files', 'empty.bin'), '');
    const r = await notify(['--channel', CHANNEL, '--file', 'nope.mp4', '--file', 'empty.bin', 'render finished']);

    expect(r.code).toBe(3);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.multipart).toBe(false);
    expect(posts[0]!.content).toStartWith('render finished\n\n⚠️ **2 file(s) could not be attached**');
    expect(posts[0]!.content).toContain(`\`${join(root, 'files', 'nope.mp4')}\` — there is no such file`);
    expect(posts[0]!.content).toContain('empty.bin` — the file is empty (0 bytes)');
  });

  test('one oversized file does not keep the others from arriving', async () => {
    fake.fileLimit = 1000;
    const small = makeFile('thumb.png', 500);
    const big = makeFile('ep12.mp4', 5000);
    const other = makeFile('subs.srt', 300);
    const r = await notify(['--channel', CHANNEL, '--file', small.path, '--file', big.path, '--file', other.path, 'all three']);

    expect(r.code).toBe(3);
    expect(posts.map((p) => p.files)).toEqual([[small.upload], [other.upload], []]);
    expect(posts[2]!.content).toStartWith('all three\n\n⚠️ **1 file(s) could not be attached**');
    expect(posts[2]!.content).toContain(big.path);
    expect(posts[2]!.content).not.toContain(small.path);
  });

  test('a file over the hard size cap is not even tried', async () => {
    const f = makeFile('huge.mov', 2 * 1024 * 1024);
    const r = await notify(['--channel', CHANNEL, '--file', f.path, 'done'], undefined, { NOTIFY_MAX_FILE_MB: '1' });

    expect(r.code).toBe(3);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.multipart).toBe(false);
    expect(posts[0]!.content).toContain('at 2.0 MB it is over the 1 MB');
  });

  test('an upload that stalls is cut off, and the text still goes out', async () => {
    fake.stallUploadsMs = 3000;
    const f = makeFile('ep12.mp4');
    const r = await notify(['--channel', CHANNEL, '--file', f.path, 'render finished'], undefined, {
      NOTIFY_UPLOAD_TIMEOUT: '1',
    });

    expect(r.code).toBe(3);
    expect(posts.filter((p) => !p.multipart).map((p) => p.content)).toEqual([
      expect.stringContaining('render finished\n\n⚠️ **1 file(s) could not be attached**'),
    ]);
    expect(r.err).toContain('no answer from Discord within 1s (timed out)');
  });

  test('with the relay up, the fallback text goes through the relay', async () => {
    fake.relayUp = true;
    const r = await notify(['--channel', CHANNEL, '--file', 'nope.mp4', 'render finished']);

    expect(r.code).toBe(3);
    expect(posts).toEqual([]);
    expect(relayed).toHaveLength(1);
    expect(relayed[0]!.channel_id).toBe(CHANNEL);
    expect(relayed[0]!.text).toStartWith('render finished\n\n⚠️ **1 file(s) could not be attached**');
  });
});

describe('when the channel cannot be posted to, the owner hears about it', () => {
  test('unknown channel: the message and the file\'s path go to the owner DM, exit 1', async () => {
    const f = makeFile('ep12.mp4');
    const r = await notify(['--channel', GONE, '--file', f.path, 'Episode 12 is rendered']);

    expect(r.code).toBe(1);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.channel).toBe(DM);
    expect(posts[0]!.content).toContain(`could not be posted to channel <#${GONE}>`);
    expect(posts[0]!.content).toContain('Unknown Channel (HTTP 404, Discord code 10003)');
    expect(posts[0]!.content).toContain('Episode 12 is rendered');
    expect(posts[0]!.content).toContain(f.path);
    expect(r.err).toContain(`NOT delivered to channel <#${GONE}>`);
    expect(r.err).toContain("sent to the owner's DM instead");
  });

  test('a --channel with no id after it (an unset $CH) does not swallow --file or the message', async () => {
    const f = makeFile('ep12.mp4');
    const r = await notify(['--channel', '--file', f.path, 'Episode 12 is rendered']);

    expect(r.code).toBe(1);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.channel).toBe(DM);
    expect(posts[0]!.content).toContain('--channel was given without a channel id');
    expect(posts[0]!.content).toContain('Episode 12 is rendered');
    expect(posts[0]!.content).toContain(f.path);
  });

  test('plain text to an unknown channel is redirected the same way', async () => {
    const r = await notify(['--channel', GONE, 'build finished']);

    expect(r.code).toBe(1);
    expect(posts.map((p) => p.channel)).toEqual([DM]);
    expect(posts[0]!.content).toContain('build finished');
  });

  test('nothing reachable at all: exit 1 and both failures on stderr', async () => {
    const db = new Database(join(root, 'data', 'app.db'));
    db.run("UPDATE settings SET value = ? WHERE key = 'discord_dm_channel_id'", [GONE]);
    db.close();
    const r = await notify(['--channel', GONE, 'build finished']);

    expect(r.code).toBe(1);
    expect(posts).toEqual([]);
    expect(r.err).toContain('NOT delivered to channel');
    expect(r.err).toContain("the owner's DM failed as well");
  });
});

describe('plain text (unchanged behaviour)', () => {
  test('goes through the relay when it is up', async () => {
    fake.relayUp = true;
    const r = await notify(['--channel', CHANNEL, 'deploy done; all green']);

    expect(r).toEqual({ code: 0, out: '', err: '' });
    expect(relayed).toEqual([{ text: 'deploy done; all green', format: 'md', source: 'notify', channel_id: CHANNEL } as never]);
    expect(posts).toEqual([]);
  });

  test('goes straight to Discord, chunked, when the relay is down — and is recorded', async () => {
    const text = 'y'.repeat(2000);
    const r = await notify([], text);

    expect(r).toEqual({ code: 0, out: '', err: '' });
    expect(posts.map((p) => [p.channel, p.content?.length, p.multipart])).toEqual([[DM, 1900, false], [DM, 100, false]]);
    expect(rows('SELECT session_key FROM pending_context')).toEqual([{ session_key: `claude_session_id:dm:${DM}` }]);
    expect(lookups).toBe(0);
  });

  test('an empty message is a silent no-op', async () => {
    const r = await notify([], '  \n');
    expect(r).toEqual({ code: 0, out: '', err: '' });
    expect(posts).toEqual([]);
  });

  test('no bot token: fails loudly', async () => {
    const db = new Database(join(root, 'data', 'app.db'));
    db.run("DELETE FROM settings WHERE key = 'discord_bot_token'");
    db.close();
    const r = await notify(['hello']);

    expect(r.code).toBe(1);
    expect(r.err).toContain('no discord_bot_token in');
  });
});

describe('bin/discord', () => {
  test('send --file hands over to bin/notify', async () => {
    const f = makeFile('chart.png');
    const r = await run(DISCORD, ['send', CHANNEL, '--file', f.path, 'numbers; as promised']);

    expect(r.code).toBe(0);
    expect(posts).toEqual([{ channel: CHANNEL, content: 'numbers; as promised', files: [f.upload], multipart: true }]);
  });

  test('send without --file is still a plain text send', async () => {
    const r = await run(DISCORD, ['send', CHANNEL, 'hello; there']);

    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe('{"ok":true}');
    expect(posts).toEqual([{ channel: CHANNEL, content: 'hello; there', files: [], multipart: false }]);
  });
});
