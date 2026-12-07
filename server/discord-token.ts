/**
 * Replacing the Discord bot token after onboarding — the dashboard's
 * "Replace token".
 *
 * Two different things happen under that one button, and telling them apart
 * is the point of this module:
 *
 *  - **Same bot, new token** (the token was reset in the Developer Portal).
 *    Only the token changes. Owner, allowed users, channel modes and every
 *    conversation stay exactly as they were.
 *  - **A different bot.** The owner and the allowlist are Discord *user* ids
 *    and stay valid, as do channel ids. What belongs to the old bot is its
 *    application id and its DM channel with the owner (a DM channel exists
 *    per bot–user pair), so those are replaced. This only happens when the
 *    caller says so (`allowSwitch`): pasting another app's token by mistake
 *    must not quietly move the relay to another bot.
 *
 * The token is validated with Discord before anything is written, and it is
 * never returned or logged — callers get a hint (last 4 characters) only.
 *
 * No imports from db.ts / discord.ts: everything it touches comes in through
 * `deps`, so the tests run it against a plain Map and a fake Discord.
 */

export type BotInfo = { id: string; username: string };

/**
 * The bot's user id, read from the token itself: a bot token is
 * `<base64(user id)>.<timestamp>.<signature>`. This works without a network
 * call — and for a token Discord no longer accepts, which is exactly the
 * token we hold after a reset.
 */
export function botIdFromToken(token: string): string | null {
  const head = token.trim().split('.')[0] ?? '';
  if (!head || !/^[A-Za-z0-9+/_=-]+$/.test(head)) return null;
  const id = Buffer.from(head, 'base64').toString('utf8');
  return /^\d{15,22}$/.test(id) ? id : null;
}

/** What the dashboard may show of a token: enough to tell two apart, no more. */
export function tokenHint(token: string): string {
  const t = token.trim();
  return t.length >= 24 ? `••••${t.slice(-4)}` : '••••';
}

/** Strip what people paste along with a token: quotes, a "Bot " prefix. */
export function cleanToken(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/^Bot\s+/i, '')
    .trim();
}

export type TokenLookup =
  | { ok: true; bot: BotInfo; appId: string | null }
  /** `rejected`: Discord answered and said no (401) — as opposed to not answering. */
  | { ok: false; error: string; rejected: boolean };

export type ReplaceDeps = {
  get(key: string): string | null;
  set(key: string, value: string): void;
  del(key: string): void;
  /** Ask Discord who a token belongs to. */
  lookup(token: string): Promise<TokenLookup>;
  /** Open (or fetch) the DM channel between the token's bot and a user. */
  openDm(userId: string, token: string): Promise<string | null>;
  /** The settings key of the conversation in a DM channel. */
  dmSessionKey(channelId: string): string;
};

export type ReplaceResult =
  | { ok: false; status: 400 | 502; error: string }
  /** A valid token of another bot, and the caller did not allow a switch. Nothing was written. */
  | {
      ok: true;
      applied: false;
      reason: 'different_bot';
      current: { id: string | null; username: string | null };
      bot: BotInfo;
    }
  | {
      ok: true;
      applied: true;
      /** The token pasted is the one already stored. */
      unchanged: boolean;
      /** The relay now runs as a different bot than before. */
      switched: boolean;
      bot: BotInfo;
      app_id: string | null;
    };

export async function replaceBotToken(
  raw: string,
  opts: { allowSwitch: boolean },
  deps: ReplaceDeps
): Promise<ReplaceResult> {
  const token = cleanToken(raw);
  if (!token) return { ok: false, status: 400, error: 'Paste the bot token first.' };
  if (/\s/.test(token)) {
    return { ok: false, status: 400, error: 'That is not a bot token — a token has no spaces or line breaks.' };
  }

  const look = await deps.lookup(token);
  if (!look.ok) {
    return look.rejected
      ? {
          ok: false,
          status: 400,
          error:
            'Discord rejected this token. Copy it again from the Developer Portal (Bot → Reset Token) — nothing was changed.',
        }
      : {
          ok: false,
          status: 502,
          error: `Could not reach Discord to check the token (${look.error}) — nothing was changed. Try again.`,
        };
  }

  const current = deps.get('discord_bot_token');
  // The app id equals the bot's user id for every app created since 2016, so
  // it is a fair fallback should a stored token ever not decode.
  const currentId = current ? (botIdFromToken(current) ?? deps.get('discord_app_id')) : null;
  const same = currentId !== null && currentId === look.bot.id;

  if (!same && !opts.allowSwitch) {
    return {
      ok: true,
      applied: false,
      reason: 'different_bot',
      current: { id: currentId, username: deps.get('discord_bot_username') },
      bot: look.bot,
    };
  }

  deps.set('discord_bot_token', token);
  deps.set('discord_bot_username', look.bot.username);
  if (look.appId) deps.set('discord_app_id', look.appId);

  if (!same) {
    // The cached owner DM belongs to the old bot; the new bot cannot post in it.
    const oldDm = deps.get('discord_dm_channel_id');
    deps.del('discord_dm_channel_id');
    const owner = deps.get('discord_owner_id');
    const newDm = owner ? await deps.openDm(owner, token) : null;
    if (newDm) {
      deps.set('discord_dm_channel_id', newDm);
      // Carry the owner's DM conversation over: same person, same agent
      // session, just a different bot account in between.
      if (oldDm && oldDm !== newDm) {
        const from = deps.dmSessionKey(oldDm);
        const to = deps.dmSessionKey(newDm);
        const session = deps.get(from);
        if (session && !deps.get(to)) {
          deps.set(to, session);
          deps.del(from);
        }
      }
    }
  }

  return {
    ok: true,
    applied: true,
    unchanged: token === current,
    switched: !same,
    bot: look.bot,
    app_id: look.appId,
  };
}
