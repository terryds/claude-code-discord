import { resolve, extname } from 'node:path';
import { existsSync, statSync, readFileSync } from 'node:fs';
import {
  getSetting,
  setSetting,
  deleteSetting,
  recentMessages,
  recentFeed,
  listBookmarks,
  getBookmark,
  addBookmark,
  updateBookmark,
  deleteBookmark,
  listJobs,
  getJob,
  getJobByName,
  addJob,
  updateJob,
  deleteJob,
  logMessage,
  addPendingContext,
} from './db.ts';
import {
  startJobScheduler,
  syncJobs,
  runJobNow,
  nextRunAt,
  validateSchedule,
  isJobRunning,
} from './jobs.ts';
import { fetchBookmarkMeta } from './bookmark-meta.ts';
import {
  discordApi,
  getBotInfo,
  getApplicationId,
  getDiscordConfig,
  inviteUrl,
  listGuilds,
  listGuildTextChannels,
  ownerDmChannelId,
  dmSessionKey,
  sessionKeyForChannel,
  sendDiscord,
  getStepDeleteSeconds,
  setStepDeleteSeconds,
  STEP_DELETE_CHOICES,
} from './discord.ts';
import {
  isAuthMethod,
  getAuthConfig,
  setAuthMethod,
  setApiKey,
  getLastAuthProbe,
  saveAuthProbe,
  clearAuthProbe,
} from './engine.ts';
import { claudeEngine } from './claude-runner.ts';
import { getPersona, setPersona, isCustomPersona, DEFAULT_PERSONA } from './persona.ts';
import {
  startClaudeLogin,
  submitClaudeLoginCode,
  cancelClaudeLogin,
  claudeLoginStatus,
} from './claude-login.ts';
import {
  updateInfo,
  checkForUpdates,
  startUpdate,
  currentVersion,
  isPm2Managed,
  isUpdateRunning,
} from './updater.ts';
import {
  checkAndAnnounce,
  UPDATE_CHECK_MS,
  UPDATE_FIRST_CHECK_MS,
  type UpdateWatchOutcome,
} from './update-watch.ts';
import { getDashboardUrl } from './dashboard-url.ts';
import { getCachedMcp, refreshMcp, listPlugins, checkRequiredSkills } from './capabilities.ts';
import { listSkills } from './skills.ts';
import { memoriesReport } from './memories.ts';
import { botIdFromToken, replaceBotToken, tokenHint } from './discord-token.ts';
import {
  startListener,
  syncListener,
  getConnectedBot,
  isRelayEnabled,
  setRelayEnabled,
  setCaptureMode,
  getCapturedUser,
  getDefaultChannelMode,
  setDefaultChannelMode,
  clearAllSessions,
  stopAllRuns,
} from './discord-listener.ts';
import {
  listAllowedUsers,
  addAllowedUser,
  removeAllowedUser,
  listChannelModes,
  setChannelMode,
  clearChannelMode,
  isChannelMode,
} from './db.ts';
import {
  getModel,
  setModel,
  parseModel,
  getEffort,
  setEffort,
  isEffortLevel,
  MODEL_ALIASES,
  EFFORT_LEVELS,
} from './engine.ts';
import { setDashboardPort } from './dashboard-url.ts';
import { hostLoginExpiresAt } from './claude-credentials.ts';
import { startAuthExpiryWatch } from './auth-watch.ts';

// Default to 8100 (distinct from the Telegram relay's 8000, so both can run
// on one host); fall back to 8101 if it's taken. An explicit PORT env var
// always wins and is used as-is (no fallback).
const PORT_CANDIDATES = process.env.PORT ? [Number(process.env.PORT)] : [8100, 8101];
const CLIENT_DIR = resolve('./dist/client');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

function json(data: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...(init.headers || {}),
    },
  });
}

function err(status: number, message: string): Response {
  return json({ error: message }, { status });
}

async function readBody<T = unknown>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    return {} as T;
  }
}

function isOnboarded(): boolean {
  return Boolean(getSetting('discord_bot_token') && getSetting('discord_owner_id'));
}

/** "myapp.example.com:3001" — the fallback bookmark title when a page has none. */
function hostLabel(url: string): string {
  try {
    const u = new URL(url);
    return u.port ? `${u.hostname}:${u.port}` : u.hostname;
  } catch {
    return url;
  }
}

/** Whether an edited URL actually points somewhere new (ignoring scheme guessing). */
function normalizedUrlChanged(input: string, current: string): boolean {
  const strip = (s: string) => s.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  return strip(input) !== strip(current);
}

/** Rough plain-text rendering of an HTML message, for Discord + agent context. */
function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

/**
 * Convert the small HTML subset Telegram-flavored senders use (b/i/a/code) to
 * Discord Markdown — links survive as [label](url) instead of being stripped
 * to bare text. Unknown tags are dropped.
 */
function htmlToMarkdown(html: string): string {
  return html
    .replace(/<a\s+href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, label: string) => {
      const text = stripHtml(label);
      const url = href.replace(/&amp;/g, '&');
      return text && url ? `[${text}](${url})` : text || url;
    })
    .replace(/<\/?(b|strong)>/gi, '**')
    .replace(/<\/?(i|em)>/gi, '*')
    .replace(/<\/?(code|pre)>/gi, '`')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

/** The slice of Bun.Server the API needs (the full type is generic across bun-types versions). */
type RequestIPServer = {
  requestIP(req: Request): { address: string } | null;
  /** Bun: per-request idle timeout in seconds (0 disables). */
  timeout?(req: Request, seconds: number): void;
};

/**
 * Auth setup + the cached status + when the host sign-in lapses — everything
 * the dashboard needs to render auth state without running a probe.
 */
async function authSummary() {
  return {
    ...getAuthConfig(),
    last: getLastAuthProbe(),
    login_expires_at: await hostLoginExpiresAt(),
  };
}

// Must exceed startClaudeLogin's 25s wait for the CLI, with headroom.
const CLAUDE_LOGIN_START_TIMEOUT_S = 35;

async function handleApi(req: Request, url: URL, server?: RequestIPServer): Promise<Response> {
  const p = url.pathname.replace(/^\/api/, '') || '/';
  const m = req.method;

  // Notification gateway for other services on this host: deliver to the
  // owner's DM (or an explicit channel), record in the dashboard feed, and
  // queue a plain-text summary the agent sees on that conversation's next
  // turn. Loopback-only; contract in the README ("Notification gateway").
  if (p === '/notify' && m === 'POST') {
    const ip = server?.requestIP(req)?.address;
    if (ip && ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
      return err(401, 'notify is loopback-only');
    }
    const requiredToken = getSetting('notify_token');
    if (requiredToken && req.headers.get('x-notify-token') !== requiredToken) {
      return err(401, 'bad or missing X-Notify-Token header');
    }
    const body = await readBody<{
      text?: unknown;
      format?: unknown;
      source?: unknown;
      kind?: unknown;
      context?: unknown;
      no_context?: unknown;
      channel_id?: unknown;
      mode?: unknown;
    }>(req);
    const rawText = typeof body.text === 'string' ? body.text.trim() : '';
    const source = typeof body.source === 'string' ? body.source.trim() : '';
    const kind = typeof body.kind === 'string' && body.kind.trim() ? body.kind.trim() : null;
    if (!rawText) return err(400, 'text is required');
    if (!source) return err(400, 'source is required');
    if (body.mode !== undefined && body.mode !== 'deliver') {
      return err(400, 'unsupported mode — only "deliver" exists ("agent" is reserved)');
    }
    // Discord renders Markdown natively, so "md" and "plain" send as-is;
    // "html" (the Telegram relay's default — accepted so the same payload
    // works against both relays) is converted to Markdown first, keeping
    // links as [label](url) instead of stripping them.
    const format = body.format === undefined ? 'md' : body.format;
    if (format !== 'html' && format !== 'plain' && format !== 'md') {
      return err(400, 'format must be "md", "plain", or "html"');
    }
    const text = format === 'html' ? htmlToMarkdown(rawText) : rawText;
    if (!text) return err(400, 'text is empty after HTML conversion');
    if (!isOnboarded()) return err(503, 'relay not linked to a Discord owner yet');

    const explicitChannel =
      typeof body.channel_id === 'string' && body.channel_id.trim()
        ? body.channel_id.trim()
        : null;
    const dm = explicitChannel ? null : await ownerDmChannelId();
    const dest = explicitChannel ?? dm;
    if (!dest) return err(503, "couldn't resolve the owner's DM channel");

    // Suppress link-preview embeds — a many-link digest would otherwise
    // become an embed wall (mirrors the Telegram relay's
    // disable_web_page_preview). Links stay tappable.
    const r = await sendDiscord(dest, text, { suppressEmbeds: true });
    logMessage({
      direction: 'out',
      text: `[${source}${kind ? ` · ${kind}` : ''}] ${text}`,
      session_id: null,
      ok: r.ok,
      error: r.ok ? null : (r.error ?? null),
    });
    // Non-2xx on failure so callers with retry semantics can retry later.
    if (!r.ok) return err(502, r.error ?? 'Discord send failed');
    if (body.no_context !== true) {
      const context =
        typeof body.context === 'string' && body.context.trim()
          ? body.context.trim()
          : stripHtml(rawText);
      if (context) {
        // Queue under the conversation the alert landed in, so the next
        // message *there* gets the FYI.
        const sessionKey = explicitChannel
          ? await sessionKeyForChannel(explicitChannel)
          : dmSessionKey(dest);
        addPendingContext({ source, kind, text: context, sessionKey });
      }
    }
    return json({ ok: true });
  }

  if (p === '/status' && m === 'GET') {
    const cfg = getDiscordConfig();
    const info = cfg.botToken ? await getBotInfo(cfg.botToken) : null;
    const bot = info?.ok ? info.bot : null;
    // Remember the name, so the dashboard can still say which bot this is
    // once Discord stops accepting the token.
    if (bot && getSetting('discord_bot_username') !== bot.username) {
      setSetting('discord_bot_username', bot.username);
    }
    const appId = cfg.botToken ? await getApplicationId() : null;
    return json({
      onboarded: isOnboarded(),
      bot_token_set: Boolean(cfg.botToken),
      bot,
      // The token itself never leaves the server — only its last characters.
      token_hint: cfg.botToken ? tokenHint(cfg.botToken) : null,
      // Discord answered 401: the token was reset or revoked.
      token_rejected: Boolean(info && !info.ok && info.status === 401),
      bot_error: info && !info.ok ? info.error : null,
      bot_id: bot?.id ?? (cfg.botToken ? botIdFromToken(cfg.botToken) : null),
      bot_username: bot?.username ?? getSetting('discord_bot_username'),
      // The gateway connection that receives messages (REST working is not enough).
      listening: getConnectedBot() !== null,
      app_id: appId,
      invite_url: appId ? inviteUrl(appId) : null,
      owner_id: cfg.ownerId,
      owner_username: getSetting('discord_owner_username'),
      relay_enabled: isRelayEnabled(),
      default_mode: getDefaultChannelMode(),
      model: getModel(),
      effort: getEffort(),
      auth: await authSummary(),
    });
  }

  // Verify the Claude CLI is installed. `/claude-check` kept as an alias.
  if ((p === '/agent-check' || p === '/claude-check') && m === 'GET') {
    const result = await claudeEngine.check();
    return json(result);
  }

  // Live-probe whether the CLI is authenticated. Slow (runs a tiny real turn).
  if (p === '/auth-check' && m === 'GET') {
    const result = await claudeEngine.checkAuth();
    // Cache the outcome so the dashboard can show auth state without
    // re-probing on every load.
    const rec = saveAuthProbe(result);
    return json({ ...result, checked_at: rec.checked_at, login_expires_at: await hostLoginExpiresAt() });
  }

  // Read the persisted auth setup (method + whether a key is saved) and the
  // last cached probe result, without probing. Used by the dashboard to render
  // the current state cheaply.
  if (p === '/auth-config' && m === 'GET') {
    return json(await authSummary());
  }

  // Update auth setup: switch method and/or save (or clear) the API key.
  if (p === '/auth-config' && m === 'POST') {
    const body = await readBody<{ method?: string; apiKey?: string }>(req);
    if (body.method !== undefined) {
      if (!isAuthMethod(body.method)) {
        return err(400, 'method must be "subscription" or "apikey"');
      }
      setAuthMethod(body.method);
      clearAuthProbe(); // setup changed — the cached probe no longer applies
    }
    // An explicit empty string clears the saved key; undefined leaves it alone.
    if (body.apiKey !== undefined) {
      setApiKey(body.apiKey);
      clearAuthProbe();
    }
    return json({ ok: true, ...getAuthConfig() });
  }

  // Claude subscription sign-in, driven from the dashboard (no terminal).
  // Start → returns the authorize URL; the user authorizes and pastes the code.
  if (p === '/auth/claude-login/start' && m === 'POST') {
    // This request legitimately sits silent for up to 25s while the CLI boots
    // and prints its URL. Bun's default 10s idle timeout would drop the
    // connection first (a 502 behind a proxy), so raise it for this request
    // only — every other route keeps the default.
    server?.timeout?.(req, CLAUDE_LOGIN_START_TIMEOUT_S);
    try {
      return json(await startClaudeLogin());
    } catch (e) {
      return err(400, e instanceof Error ? e.message : String(e));
    }
  }

  if (p === '/auth/claude-login/code' && m === 'POST') {
    const body = await readBody<{ code?: string }>(req);
    const result = await submitClaudeLoginCode(body.code || '');
    if (!result.ok) return err(400, result.error || 'Sign-in failed.');
    return json({ ok: true });
  }

  // Poll the in-progress sign-in: { state: 'idle'|'awaiting'|'done'|'error' }.
  if (p === '/auth/claude-login/status' && m === 'GET') {
    return json(claudeLoginStatus());
  }

  if (p === '/auth/claude-login/cancel' && m === 'POST') {
    cancelClaudeLogin();
    return json({ ok: true });
  }

  // Read-only inventory for the Capabilities page. Skills and plugins are
  // cheap filesystem scans; the MCP list is served from cache (a live check
  // takes seconds) — POST /capabilities/mcp/refresh re-runs it.
  if (p === '/capabilities' && m === 'GET') {
    return json({
      skills: listSkills(),
      plugins: listPlugins(),
      mcp: getCachedMcp(),
      required_skills: checkRequiredSkills(),
    });
  }

  if (p === '/capabilities/mcp/refresh' && m === 'POST') {
    return json(await refreshMcp());
  }

  // Read-only view of Claude Code's auto-memory + instruction files.
  if (p === '/memories' && m === 'GET') {
    return json(memoriesReport());
  }

  if (p === '/persona' && m === 'GET') {
    return json({
      persona: getPersona(),
      custom: isCustomPersona(),
      default_persona: DEFAULT_PERSONA,
    });
  }

  if (p === '/persona' && m === 'POST') {
    const body = await readBody<{ persona?: string }>(req);
    // Persona is injected at session start, so stop in-flight runs and clear
    // sessions — the next message picks it up in a fresh conversation.
    stopAllRuns();
    clearAllSessions();
    setPersona(body.persona ?? '');
    return json({ ok: true, persona: getPersona(), custom: isCustomPersona() });
  }

  if (p === '/onboarding/save-token' && m === 'POST') {
    const body = await readBody<{ token?: string }>(req);
    const token = (body.token || '').trim();
    if (!token) return err(400, 'Token required');
    const r = await getBotInfo(token);
    if (!r.ok) return err(400, `Invalid token: ${r.error}`);
    setSetting('discord_bot_token', token);
    // Reset any prior owner link so capture starts fresh; resolve and cache
    // the application id (used for the invite URL and slash commands).
    deleteSetting('discord_owner_id');
    deleteSetting('discord_owner_username');
    deleteSetting('discord_dm_channel_id');
    const appId = await getApplicationId(token);
    if (appId) setSetting('discord_app_id', appId);
    return json({ ok: true, bot: r.bot, invite_url: appId ? inviteUrl(appId) : null });
  }

  // Replace the bot token after onboarding (it was reset in the Developer
  // Portal, or the relay should run as another bot) without the "Reset
  // everything" that used to be the only way. What is kept and what is
  // replaced: server/discord-token.ts.
  if (p === '/discord/token' && m === 'POST') {
    if (!isOnboarded()) return err(409, 'Finish onboarding first');
    const body = await readBody<{ token?: unknown; allow_switch?: unknown }>(req);
    const r = await replaceBotToken(
      typeof body.token === 'string' ? body.token : '',
      { allowSwitch: body.allow_switch === true },
      {
        get: getSetting,
        set: setSetting,
        del: deleteSetting,
        lookup: async (token) => {
          const info = await getBotInfo(token);
          if (!info.ok) return { ok: false, error: info.error, rejected: info.status === 401 };
          const app = await discordApi<{ id: string }>('GET', '/applications/@me', undefined, token);
          return { ok: true, bot: info.bot, appId: app.ok ? app.data.id : null };
        },
        openDm: async (userId, token) => {
          const dm = await discordApi<{ id: string }>(
            'POST',
            '/users/@me/channels',
            { recipient_id: userId },
            token
          );
          return dm.ok ? dm.data.id : null;
        },
        dmSessionKey,
      }
    );
    if (!r.ok) return err(r.status, r.error);
    if (!r.applied) return json({ applied: false, reason: r.reason, current: r.current, bot: r.bot });
    // Reconnect now rather than at the watchdog's next tick. Forced when the
    // same token was pasted again: that is someone trying to revive a
    // connection that went dead.
    void syncListener({ force: r.unchanged }).catch((e) =>
      console.error('[discord] reconnect after token change:', e)
    );
    console.log(
      `[discord] bot token ${r.unchanged ? 're-applied' : 'replaced'} from the dashboard — @${r.bot.username}` +
        (r.switched ? ' (switched to a different bot)' : '')
    );
    return json({
      applied: true,
      unchanged: r.unchanged,
      switched: r.switched,
      bot: r.bot,
      invite_url: r.app_id ? inviteUrl(r.app_id) : null,
    });
  }

  if (p === '/onboarding/start-capture' && m === 'POST') {
    if (!getSetting('discord_bot_token')) return err(400, 'Save a bot token first');
    setCaptureMode(true);
    return json({ ok: true });
  }

  if (p === '/onboarding/captured' && m === 'GET') {
    const c = getCapturedUser();
    return json({ user_id: c?.user_id ?? null, username: c?.username ?? null });
  }

  if (p === '/onboarding/cancel-capture' && m === 'POST') {
    setCaptureMode(false);
    return json({ ok: true });
  }

  // Allowed users: who may talk to the bot. The onboarding user is the owner
  // (first row, matches discord_owner_id) and can't be removed.
  if (p === '/allowed-users' && m === 'GET') {
    return json({ users: listAllowedUsers(), owner_id: getSetting('discord_owner_id') });
  }

  if (p === '/allowed-users' && m === 'POST') {
    const body = await readBody<{ user_id?: string; username?: string }>(req);
    const userId = (body.user_id || '').trim();
    if (!/^\d{5,25}$/.test(userId)) {
      return err(400, 'user_id must be a Discord user id (a long number)');
    }
    addAllowedUser(userId, (body.username || '').trim() || null);
    return json({ ok: true, users: listAllowedUsers() });
  }

  const auDelete = p.match(/^\/allowed-users\/(\d+)$/);
  if (auDelete && m === 'DELETE') {
    const userId = auDelete[1];
    if (userId === getSetting('discord_owner_id')) {
      return err(400, "The owner can't be removed");
    }
    if (!removeAllowedUser(userId)) return err(404, 'No such user');
    return json({ ok: true, users: listAllowedUsers() });
  }

  // Channels & response modes: the bot's guilds' text channels merged with the
  // saved per-channel overrides, plus the global default mode.
  if (p === '/channels' && m === 'GET') {
    const overrides = listChannelModes();
    const g = await listGuilds();
    if (!g.ok) {
      // Still show saved overrides so the page works while Discord is down.
      return json({
        default_mode: getDefaultChannelMode(),
        guilds: [],
        channels: [],
        overrides,
        error: g.error,
      });
    }
    const channels: Array<{ id: string; name: string; guild_id: string; guild_name: string }> = [];
    for (const guild of g.guilds) {
      const c = await listGuildTextChannels(guild.id);
      if (!c.ok) continue;
      for (const ch of c.channels) {
        channels.push({ id: ch.id, name: ch.name, guild_id: guild.id, guild_name: guild.name });
      }
    }
    return json({ default_mode: getDefaultChannelMode(), guilds: g.guilds, channels, overrides });
  }

  if (p === '/channel-mode' && m === 'POST') {
    const body = await readBody<{
      channel_id?: string;
      mode?: string;
      channel_name?: string;
      guild_name?: string;
    }>(req);
    const channelId = (body.channel_id || '').trim();
    if (!channelId) return err(400, 'channel_id required');
    const mode = (body.mode || '').trim();
    if (mode === 'default') {
      clearChannelMode(channelId);
      return json({ ok: true });
    }
    if (!isChannelMode(mode)) {
      return err(400, 'mode must be "free", "mention", "ignore", or "default"');
    }
    setChannelMode(channelId, mode, {
      channel_name: body.channel_name ?? null,
      guild_name: body.guild_name ?? null,
    });
    return json({ ok: true });
  }

  if (p === '/default-mode' && m === 'POST') {
    const body = await readBody<{ mode?: string }>(req);
    const mode = (body.mode || '').trim();
    if (!isChannelMode(mode)) return err(400, 'mode must be "free", "mention", or "ignore"');
    setDefaultChannelMode(mode);
    return json({ ok: true, default_mode: mode });
  }

  // Model & effort passed to `claude -p` (--model / --effort). Empty clears.
  if (p === '/model' && m === 'GET') {
    return json({
      model: getModel(),
      effort: getEffort(),
      model_aliases: MODEL_ALIASES,
      effort_levels: EFFORT_LEVELS,
    });
  }

  if (p === '/model' && m === 'POST') {
    const body = await readBody<{ model?: string; effort?: string }>(req);
    const model = typeof body.model === 'string' ? parseModel(body.model) : undefined;
    const effort = typeof body.effort === 'string' ? body.effort.trim() : undefined;
    // Validate both before saving either.
    if (body.model !== undefined && model === undefined) {
      return err(400, 'model must be an alias or a model id (one word, or empty to clear)');
    }
    if (effort && !isEffortLevel(effort)) {
      return err(400, `effort must be one of ${EFFORT_LEVELS.join(', ')} (or empty to clear)`);
    }
    if (effort !== undefined) setEffort(effort);
    const sync = model === undefined ? null : setModel(model);
    return json({
      ok: true,
      model: getModel(),
      effort: getEffort(),
      // Claude Code's settings file could not follow; the relay's setting did.
      settings_error: sync && !sync.ok ? `${sync.path}: ${sync.error}` : null,
    });
  }

  // How long streamed step messages stay in Discord before the relay deletes
  // them. Seconds; 0 = never delete. Final replies are never deleted.
  if (p === '/step-delete' && m === 'GET') {
    return json({ seconds: getStepDeleteSeconds(), choices: STEP_DELETE_CHOICES });
  }

  if (p === '/step-delete' && m === 'POST') {
    const body = await readBody<{ seconds?: number }>(req);
    const s = body.seconds;
    if (typeof s !== 'number' || !Number.isInteger(s) || s < 0 || s > 86400) {
      return err(400, 'seconds must be an integer between 0 (never) and 86400');
    }
    setStepDeleteSeconds(s);
    return json({ ok: true, seconds: getStepDeleteSeconds() });
  }

  if (p === '/relay' && m === 'POST') {
    const body = await readBody<{ enabled?: boolean }>(req);
    const enabled = Boolean(body.enabled);
    if (enabled && !isOnboarded()) return err(400, 'Finish onboarding first');
    setRelayEnabled(enabled);
    return json({ ok: true, enabled });
  }

  // Self-update: version info, remote check (git fetch), and launch of
  // bin/safe-update-relay (detached — it restarts this process via pm2).
  if (p === '/update/info' && m === 'GET') {
    return json({ ...updateInfo(), notices: updateNoticesEnabled() });
  }

  if (p === '/update/check' && m === 'POST') {
    const r = await checkForUpdates();
    if (!r.ok) return err(502, r.error);
    return json(r);
  }

  // The "DM me when an update is available" switch.
  if (p === '/update/notices' && m === 'POST') {
    const body = await readBody<{ enabled?: unknown }>(req);
    if (typeof body.enabled !== 'boolean') return err(400, 'enabled must be true or false');
    setSetting(UPDATE_NOTICES_KEY, body.enabled ? '1' : '0');
    // Switched on: look now instead of leaving it to the next 6-hourly check.
    if (body.enabled) void runUpdateWatch();
    return json({ ok: true, notices: body.enabled });
  }

  if (p === '/update/run' && m === 'POST') {
    const r = startUpdate();
    if (!r.ok) return err(409, r.error);
    return json({ ok: true });
  }

  // Bookmarks: quick links to other apps (often ones the agent deployed on
  // other ports of this host), shown at the top of the dashboard. Creating or
  // changing a URL fetches the page's title + favicon server-side.
  if (p === '/bookmarks' && m === 'GET') {
    return json({ bookmarks: listBookmarks() });
  }

  if (p === '/bookmarks' && m === 'POST') {
    const body = await readBody<{ url?: string; title?: string }>(req);
    const rawUrl = (body.url || '').trim();
    if (!rawUrl) return err(400, 'URL required');
    const meta = await fetchBookmarkMeta(rawUrl);
    const explicitTitle = (body.title || '').trim();
    const title = explicitTitle || meta.title || hostLabel(meta.url);
    const bookmark = addBookmark({ url: meta.url, title, favicon: meta.favicon });
    return json({ ok: true, bookmark });
  }

  const bmEdit = p.match(/^\/bookmarks\/(\d+)$/);
  if (bmEdit && m === 'POST') {
    const id = Number(bmEdit[1]);
    const existing = getBookmark(id);
    if (!existing) return err(404, 'No such bookmark');
    const body = await readBody<{ url?: string; title?: string }>(req);
    const rawUrl = (body.url ?? '').trim();
    const explicitTitle = (body.title ?? '').trim();

    if (rawUrl && normalizedUrlChanged(rawUrl, existing.url)) {
      // URL changed — refetch metadata for the new target.
      const meta = await fetchBookmarkMeta(rawUrl);
      const bookmark = updateBookmark(id, {
        url: meta.url,
        title: explicitTitle || meta.title || hostLabel(meta.url),
        favicon: meta.favicon,
      });
      return json({ ok: true, bookmark });
    }

    const bookmark = updateBookmark(id, explicitTitle ? { title: explicitTitle } : {});
    return json({ ok: true, bookmark });
  }

  if (bmEdit && m === 'DELETE') {
    if (!deleteBookmark(Number(bmEdit[1]))) return err(404, 'No such bookmark');
    return json({ ok: true });
  }

  const bmRefresh = p.match(/^\/bookmarks\/(\d+)\/refresh$/);
  if (bmRefresh && m === 'POST') {
    const id = Number(bmRefresh[1]);
    const existing = getBookmark(id);
    if (!existing) return err(404, 'No such bookmark');
    const meta = await fetchBookmarkMeta(existing.url);
    // Only overwrite fields the fetch actually produced — a temporarily-down
    // app shouldn't wipe the icon and title we already have.
    const bookmark = updateBookmark(id, {
      ...(meta.title ? { title: meta.title } : {}),
      ...(meta.favicon ? { favicon: meta.favicon } : {}),
    });
    return json({ ok: true, bookmark, reachable: Boolean(meta.title || meta.favicon) });
  }

  // Scheduled jobs: watcher scripts registered by the agent (via bin/job) or
  // the dashboard, run on a cron schedule by server/jobs.ts. Rows are the
  // source of truth — every mutation ends with syncJobs() to reconcile the
  // in-process Bun.cron registrations.
  if (p === '/jobs' && m === 'GET') {
    const jobs = listJobs().map((j) => ({
      ...j,
      next_run_at: j.enabled ? nextRunAt(j.schedule) : null,
      running: isJobRunning(j.id),
    }));
    return json({ jobs });
  }

  if (p === '/jobs' && m === 'POST') {
    const body = await readBody<{
      name?: string;
      description?: string;
      schedule?: string;
      script_path?: string;
      channel_id?: string;
    }>(req);
    const name = (body.name || '').trim();
    const schedule = (body.schedule || '').trim();
    const scriptPath = resolve((body.script_path || '').trim());
    const channelId = (body.channel_id || '').trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name)) {
      return err(400, 'name must be a short slug (letters, digits, - and _)');
    }
    if (!schedule) return err(400, 'schedule (cron expression) required');
    const bad = validateSchedule(schedule);
    if (bad) return err(400, `invalid schedule: ${bad}`);
    if (!body.script_path || !existsSync(scriptPath)) {
      return err(400, `script not found: ${scriptPath}`);
    }
    const existing = getJobByName(name);
    // Delivery channel is required — the user must have named where alerts go
    // (their DM channel id counts as an explicit choice).
    if (!channelId && !existing?.channel_id) {
      return err(400, 'channel_id (Discord delivery channel) required');
    }
    // Upsert by name so re-registering a watcher updates it in place.
    const job = existing
      ? updateJob(existing.id, {
          // Empty description on a re-register keeps the existing one.
          description: (body.description || '').trim() || existing.description,
          schedule,
          script_path: scriptPath,
          ...(channelId ? { channel_id: channelId } : {}),
        })
      : addJob({
          name,
          description: (body.description || '').trim(),
          schedule,
          script_path: scriptPath,
          channel_id: channelId,
        });
    syncJobs();
    return json({ ok: true, job: { ...job!, next_run_at: nextRunAt(job!.schedule) } });
  }

  const jobEdit = p.match(/^\/jobs\/(\d+)$/);
  if (jobEdit && m === 'POST') {
    const id = Number(jobEdit[1]);
    if (!getJob(id)) return err(404, 'No such job');
    const body = await readBody<{
      description?: string;
      schedule?: string;
      script_path?: string;
      channel_id?: string;
      enabled?: boolean;
    }>(req);
    if (body.schedule !== undefined) {
      const bad = validateSchedule(body.schedule.trim());
      if (bad) return err(400, `invalid schedule: ${bad}`);
    }
    if (body.script_path !== undefined && !existsSync(resolve(body.script_path))) {
      return err(400, `script not found: ${resolve(body.script_path)}`);
    }
    const job = updateJob(id, {
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.schedule !== undefined ? { schedule: body.schedule.trim() } : {}),
      ...(body.script_path !== undefined ? { script_path: resolve(body.script_path) } : {}),
      ...(body.channel_id !== undefined ? { channel_id: body.channel_id.trim() } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
    });
    syncJobs();
    return json({ ok: true, job });
  }

  if (jobEdit && m === 'DELETE') {
    if (!deleteJob(Number(jobEdit[1]))) return err(404, 'No such job');
    syncJobs();
    return json({ ok: true });
  }

  const jobRun = p.match(/^\/jobs\/(\d+)\/run$/);
  if (jobRun && m === 'POST') {
    const r = await runJobNow(Number(jobRun[1]));
    if ('error' in r) return err(409, r.error);
    return json({ ok: true, ...r });
  }

  if (p === '/reset-session' && m === 'POST') {
    stopAllRuns();
    clearAllSessions();
    return json({ ok: true });
  }

  if (p === '/messages' && m === 'GET') {
    const limit = Math.min(Number(url.searchParams.get('limit') || 50), 200);
    return json({ messages: recentMessages(limit) });
  }

  if (p === '/feed' && m === 'GET') {
    const limit = Math.min(Number(url.searchParams.get('limit') || 300), 1000);
    return json({ events: recentFeed(limit) });
  }

  if (p === '/reset' && m === 'POST') {
    stopAllRuns();
    setRelayEnabled(false);
    deleteSetting('discord_bot_token');
    deleteSetting('discord_app_id');
    deleteSetting('discord_owner_id');
    deleteSetting('discord_owner_username');
    deleteSetting('discord_dm_channel_id');
    clearAllSessions();
    deleteSetting('captured_user_id');
    deleteSetting('captured_username');
    deleteSetting('capture_user');
    return json({ ok: true });
  }

  return err(404, 'Not found');
}

function serveStatic(url: URL): Response {
  if (!existsSync(CLIENT_DIR)) {
    return new Response(
      [
        'Client not built yet.',
        '',
        'Run `bun run build` to build the client, or `bun run dev` for hot-reload development.',
        '',
        `Looked in: ${CLIENT_DIR}`,
      ].join('\n'),
      { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }
    );
  }
  const safePath = url.pathname.replace(/\.\./g, '');
  let filePath = resolve(CLIENT_DIR, '.' + safePath);
  if (!filePath.startsWith(CLIENT_DIR)) return new Response('Forbidden', { status: 403 });

  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    stat = null;
  }

  if (!stat || stat.isDirectory()) {
    filePath = resolve(CLIENT_DIR, 'index.html');
    try {
      stat = statSync(filePath);
    } catch {
      return new Response('Not found', { status: 404 });
    }
  }

  const ext = extname(filePath).toLowerCase();
  const ct = MIME[ext] || 'application/octet-stream';
  const data = readFileSync(filePath);
  return new Response(data, { headers: { 'Content-Type': ct } });
}

// ── Update notices ──────────────────────────────────────────────────
//
// Every 6 hours: is the checkout behind? Then DM the owner once per new
// version, telling them to send /update. The rules are in update-watch.ts;
// this is the wiring to the database and Discord.

const UPDATE_NOTICES_KEY = 'update_notices'; // '0' = off; on by default
const UPDATE_ANNOUNCED_KEY = 'update_notice_sha';

function updateNoticesEnabled(): boolean {
  return getSetting(UPDATE_NOTICES_KEY) !== '0';
}

async function runUpdateWatch(): Promise<UpdateWatchOutcome | null> {
  try {
    const outcome = await checkAndAnnounce({
      enabled: updateNoticesEnabled,
      managed: isPm2Managed,
      updateRunning: isUpdateRunning,
      check: () => checkForUpdates(),
      currentSha: () => currentVersion()?.sha ?? null,
      announced: () => getSetting(UPDATE_ANNOUNCED_KEY),
      setAnnounced: (sha) => setSetting(UPDATE_ANNOUNCED_KEY, sha),
      dashboardUrl: getDashboardUrl,
      send: async (text, context) => {
        if (!isOnboarded()) return null;
        const dm = await ownerDmChannelId();
        if (!dm) return null;
        const r = await sendDiscord(dm, text, { suppressEmbeds: true });
        logMessage({
          direction: 'out',
          text: `[update-watch] ${text}`,
          session_id: null,
          ok: r.ok,
          error: r.ok ? null : (r.error ?? null),
        });
        if (r.ok) {
          addPendingContext({
            source: 'update-watch',
            kind: 'update available',
            text: context,
            sessionKey: dmSessionKey(dm),
          });
        }
        return { ok: r.ok, error: r.ok ? undefined : (r.error ?? undefined) };
      },
    });
    if (outcome === 'announced' || outcome === 'send-failed' || outcome === 'check-failed') {
      console.log(`[update-watch] ${outcome}`);
    }
    return outcome;
  } catch (e) {
    console.error('[update-watch] check failed:', e);
    return null;
  }
}

startListener();
startJobScheduler();
startAuthExpiryWatch();
setTimeout(() => void runUpdateWatch(), UPDATE_FIRST_CHECK_MS);
setInterval(() => void runUpdateWatch(), UPDATE_CHECK_MS);

const fetchHandler = async (req: Request, server?: RequestIPServer) => {
  const url = new URL(req.url);
  if (url.pathname.startsWith('/api')) {
    try {
      return await handleApi(req, url, server);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[api] error:', msg);
      return err(500, msg);
    }
  }
  return serveStatic(url);
};

function serve() {
  for (const port of PORT_CANDIDATES) {
    try {
      return Bun.serve({ port, fetch: fetchHandler });
    } catch (e) {
      const isInUse = e instanceof Error && /EADDRINUSE|in use|address already/i.test(e.message);
      const isLast = port === PORT_CANDIDATES[PORT_CANDIDATES.length - 1];
      if (!isInUse || isLast) throw e;
      console.warn(`port ${port} is in use, trying ${PORT_CANDIDATES[PORT_CANDIDATES.indexOf(port) + 1]}…`);
    }
  }
  throw new Error('no port available');
}

const server = serve();
setDashboardPort(server.port);

console.log(`claude-code-discord-coworker listening on http://localhost:${server.port}`);
