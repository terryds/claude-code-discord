// Replacing the bot token from the dashboard: what is kept, what is replaced,
// and that nothing is written unless Discord vouched for the token.

import { describe, expect, test } from 'bun:test';
import {
  botIdFromToken,
  cleanToken,
  replaceBotToken,
  tokenHint,
  type ReplaceDeps,
  type TokenLookup,
} from './discord-token.ts';

const OLD_BOT = '111111111111111111';
const NEW_BOT = '222222222222222222';
const OWNER = '999999999999999999';

/** A token shaped like Discord's: base64(bot id).timestamp.signature — fake, but it decodes. */
const tokenFor = (botId: string, sig: string) =>
  `${Buffer.from(botId).toString('base64').replace(/=+$/, '')}.GtEsT1.${sig.padEnd(27, 'x')}`;

const STORED = tokenFor(OLD_BOT, 'stored-sig-aaaa');
const ROTATED = tokenFor(OLD_BOT, 'rotated-sig-bbbb');
const OTHER = tokenFor(NEW_BOT, 'other-bot-sig-cccc');

function setup(overrides: Partial<Record<string, string>> = {}) {
  const store = new Map<string, string>(
    Object.entries({
      discord_bot_token: STORED,
      discord_bot_username: 'oldbot',
      discord_app_id: OLD_BOT,
      discord_owner_id: OWNER,
      discord_owner_username: 'terry',
      discord_dm_channel_id: 'dm-old',
      'claude_session_id:dm:dm-old': 'session-owner-dm',
      'claude_session_id:channel:555': 'session-channel',
      relay_enabled: '1',
      ...overrides,
    }).filter((e): e is [string, string] => e[1] !== undefined)
  );
  /** What Discord says about each token. Anything else is rejected. */
  const discord = new Map<string, TokenLookup>([
    [ROTATED, { ok: true, bot: { id: OLD_BOT, username: 'oldbot' }, appId: OLD_BOT }],
    [STORED, { ok: true, bot: { id: OLD_BOT, username: 'oldbot' }, appId: OLD_BOT }],
    [OTHER, { ok: true, bot: { id: NEW_BOT, username: 'newbot' }, appId: NEW_BOT }],
  ]);
  const opened: Array<{ userId: string; token: string }> = [];
  let newDm: string | null = 'dm-new';
  const deps: ReplaceDeps = {
    get: (k) => store.get(k) ?? null,
    set: (k, v) => void store.set(k, v),
    del: (k) => void store.delete(k),
    lookup: async (t) => discord.get(t) ?? { ok: false, error: 'Discord 401: 401: Unauthorized', rejected: true },
    openDm: async (userId, token) => {
      opened.push({ userId, token });
      return newDm;
    },
    dmSessionKey: (id) => `claude_session_id:dm:${id}`,
  };
  return {
    store,
    discord,
    opened,
    deps,
    snapshot: () => Object.fromEntries(store),
    dmUnreachable: () => void (newDm = null),
  };
}

describe('botIdFromToken', () => {
  test('reads the bot id out of the token', () => {
    expect(botIdFromToken(STORED)).toBe(OLD_BOT);
    expect(botIdFromToken(`  ${OTHER}\n`)).toBe(NEW_BOT);
  });

  test('is null for anything that is not a bot token', () => {
    expect(botIdFromToken('')).toBeNull();
    expect(botIdFromToken('hello world')).toBeNull();
    expect(botIdFromToken('aGVsbG8.x.y')).toBeNull(); // decodes to "hello"
  });
});

test('tokenHint shows the last four characters and never a short token', () => {
  expect(tokenHint(STORED)).toBe(`••••${STORED.slice(-4)}`);
  expect(tokenHint('abcd')).toBe('••••');
});

test('cleanToken strips what gets pasted along', () => {
  expect(cleanToken(`  "${STORED}"\n`)).toBe(STORED);
  expect(cleanToken(`Bot ${STORED}`)).toBe(STORED);
});

describe('same bot, new token (reset in the Developer Portal)', () => {
  test('only the token changes', async () => {
    const t = setup();
    const before = t.snapshot();
    const r = await replaceBotToken(ROTATED, { allowSwitch: false }, t.deps);

    expect(r).toEqual({
      ok: true,
      applied: true,
      unchanged: false,
      switched: false,
      bot: { id: OLD_BOT, username: 'oldbot' },
      app_id: OLD_BOT,
    });
    expect(t.snapshot()).toEqual({ ...before, discord_bot_token: ROTATED });
    expect(t.opened).toEqual([]);
  });

  test('works when the stored token is already dead — its bot id comes from the token itself', async () => {
    const t = setup({ discord_app_id: undefined, discord_bot_username: undefined });
    t.discord.delete(STORED); // Discord no longer knows the old token
    const r = await replaceBotToken(ROTATED, { allowSwitch: false }, t.deps);

    expect(r).toMatchObject({ applied: true, switched: false });
    expect(t.store.get('discord_bot_token')).toBe(ROTATED);
    expect(t.store.get('discord_dm_channel_id')).toBe('dm-old');
  });

  test('pasting the token already stored is reported as unchanged', async () => {
    const t = setup();
    const r = await replaceBotToken(STORED, { allowSwitch: false }, t.deps);
    expect(r).toMatchObject({ applied: true, unchanged: true, switched: false });
  });
});

describe('a token Discord does not vouch for', () => {
  test('rejected by Discord: nothing is written', async () => {
    const t = setup();
    const before = t.snapshot();
    const r = await replaceBotToken(tokenFor(OLD_BOT, 'typo'), { allowSwitch: true }, t.deps);

    expect(r).toMatchObject({ ok: false, status: 400 });
    expect((r as { error: string }).error).toContain('Discord rejected this token');
    expect(t.snapshot()).toEqual(before);
  });

  test('Discord unreachable: nothing is written, and it says so', async () => {
    const t = setup();
    const before = t.snapshot();
    t.deps.lookup = async () => ({ ok: false, error: 'The operation timed out', rejected: false });
    const r = await replaceBotToken(ROTATED, { allowSwitch: true }, t.deps);

    expect(r).toMatchObject({ ok: false, status: 502 });
    expect((r as { error: string }).error).toContain('Could not reach Discord');
    expect(t.snapshot()).toEqual(before);
  });

  test('empty, or not a token at all', async () => {
    const t = setup();
    const before = t.snapshot();
    expect(await replaceBotToken('   ', { allowSwitch: true }, t.deps)).toMatchObject({ ok: false, status: 400 });
    expect(await replaceBotToken('two words', { allowSwitch: true }, t.deps)).toMatchObject({ ok: false, status: 400 });
    expect(t.snapshot()).toEqual(before);
  });

  test('no error message ever contains the token', async () => {
    const t = setup();
    const bad = tokenFor(OLD_BOT, 'secret-signature');
    const r = await replaceBotToken(bad, { allowSwitch: true }, t.deps);
    expect(JSON.stringify(r)).not.toContain('secret-signature');
  });
});

describe('a token of a different bot', () => {
  test('is not applied until the switch is confirmed', async () => {
    const t = setup();
    const before = t.snapshot();
    const r = await replaceBotToken(OTHER, { allowSwitch: false }, t.deps);

    expect(r).toEqual({
      ok: true,
      applied: false,
      reason: 'different_bot',
      current: { id: OLD_BOT, username: 'oldbot' },
      bot: { id: NEW_BOT, username: 'newbot' },
    });
    expect(t.snapshot()).toEqual(before);
    expect(t.opened).toEqual([]);
  });

  test('confirmed: token, app id and owner DM move to the new bot; owner, sessions and the rest stay', async () => {
    const t = setup();
    const r = await replaceBotToken(OTHER, { allowSwitch: true }, t.deps);

    expect(r).toEqual({
      ok: true,
      applied: true,
      unchanged: false,
      switched: true,
      bot: { id: NEW_BOT, username: 'newbot' },
      app_id: NEW_BOT,
    });
    expect(t.opened).toEqual([{ userId: OWNER, token: OTHER }]);
    expect(t.snapshot()).toEqual({
      discord_bot_token: OTHER,
      discord_bot_username: 'newbot',
      discord_app_id: NEW_BOT,
      discord_owner_id: OWNER,
      discord_owner_username: 'terry',
      discord_dm_channel_id: 'dm-new',
      // the owner's DM conversation follows them to the new bot
      'claude_session_id:dm:dm-new': 'session-owner-dm',
      'claude_session_id:channel:555': 'session-channel',
      relay_enabled: '1',
    });
  });

  test('when the new bot cannot open the owner DM yet, the stale DM channel is still dropped', async () => {
    const t = setup();
    t.dmUnreachable();
    const r = await replaceBotToken(OTHER, { allowSwitch: true }, t.deps);

    expect(r).toMatchObject({ applied: true, switched: true });
    expect(t.store.has('discord_dm_channel_id')).toBe(false);
    // left where it was rather than deleted
    expect(t.store.get('claude_session_id:dm:dm-old')).toBe('session-owner-dm');
  });

  test('a session already living in the new DM channel is not overwritten', async () => {
    const t = setup({ 'claude_session_id:dm:dm-new': 'already-there' });
    await replaceBotToken(OTHER, { allowSwitch: true }, t.deps);

    expect(t.store.get('claude_session_id:dm:dm-new')).toBe('already-there');
    expect(t.store.get('claude_session_id:dm:dm-old')).toBe('session-owner-dm');
  });
});
