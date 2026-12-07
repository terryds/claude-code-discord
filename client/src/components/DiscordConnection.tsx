import { useEffect, useState } from 'react';
import { api, type BotInfo, type Status } from '../api';

type Props = { status: Status; onChange: () => void };

type Health = 'online' | 'connecting' | 'rejected' | 'unreachable';

function health(status: Status): Health {
  if (status.token_rejected) return 'rejected';
  if (!status.bot) return 'unreachable';
  return status.listening ? 'online' : 'connecting';
}

const botName = (status: Status) =>
  status.bot_username ? `@${status.bot_username}` : status.bot_id ? `bot ${status.bot_id}` : 'the bot';

/**
 * Top-of-page warning when Discord no longer accepts the stored token. After
 * a token reset the bot is offline, so nobody can ask the agent to fix it
 * over Discord — this page is the only way back in. Silent otherwise.
 */
export function DiscordTokenStrip({ status }: { status: Status }) {
  if (!status.token_rejected) return null;
  return (
    <div className="rounded-lg border border-red-900/60 bg-red-950/40 text-red-100 p-4 flex items-start justify-between gap-4">
      <div className="text-sm space-y-1">
        <div className="font-medium">
          ⛔ Discord rejected the bot token — {botName(status)} is offline.
        </div>
        <div className="text-red-200/70 text-xs">
          The token was reset or revoked. Paste the new one below; owner, allowed users and
          conversations are kept.
        </div>
      </div>
      <a
        href="#discord"
        className="shrink-0 px-3 py-1.5 rounded bg-white/10 hover:bg-white/20 text-sm font-medium"
      >
        Replace token ↓
      </a>
    </div>
  );
}

/**
 * Which bot the relay runs as, whether it is connected, and "Replace token".
 * The token is never displayed — only its last characters, to tell two apart.
 */
export function DiscordConnectionCard({ status, onChange }: Props) {
  const h = health(status);
  const [open, setOpen] = useState(false);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; inviteUrl: string | null } | null>(null);
  // A valid token of a different bot: held back until the switch is confirmed.
  const [pendingSwitch, setPendingSwitch] = useState<BotInfo | null>(null);

  const formOpen = open || h === 'rejected';

  // After a token change the gateway takes a moment to come up; keep the
  // status fresh until it has.
  useEffect(() => {
    if (h !== 'connecting') return;
    const id = window.setInterval(onChange, 4000);
    return () => window.clearInterval(id);
  }, [h]);

  const close = () => {
    setOpen(false);
    setToken('');
    setError(null);
    setPendingSwitch(null);
  };

  const submit = async (allowSwitch: boolean) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const r = await api.replaceToken(token, allowSwitch);
      if (!r.applied) {
        setPendingSwitch(r.bot);
        return;
      }
      close();
      setNotice({
        text: r.switched
          ? `The relay now runs as @${r.bot.username}. Invite it to your servers, and DM it instead of the old bot — your DM conversation carries over.`
          : r.unchanged
            ? `That is the token already in use — reconnecting @${r.bot.username}.`
            : `Token replaced — @${r.bot.username} reconnects in a few seconds. Nothing else changed.`,
        inviteUrl: r.switched ? r.invite_url : null,
      });
      onChange();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const pill = {
    online: { dot: 'bg-emerald-400', text: 'text-emerald-300', label: 'Online' },
    connecting: { dot: 'bg-amber-400 animate-pulse', text: 'text-amber-300', label: 'Connecting…' },
    rejected: { dot: 'bg-red-400', text: 'text-red-300', label: 'Token rejected' },
    unreachable: { dot: 'bg-amber-400', text: 'text-amber-300', label: "Can't reach Discord" },
  }[h];

  const portalUrl = status.app_id
    ? `https://discord.com/developers/applications/${status.app_id}/bot`
    : 'https://discord.com/developers/applications';

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/30 p-5 text-sm space-y-4">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-3 flex-wrap">
            <span className="font-medium text-zinc-100">{botName(status)}</span>
            <span className={`inline-flex items-center gap-1.5 text-xs ${pill.text}`}>
              <span className={`w-1.5 h-1.5 rounded-full ${pill.dot}`} />
              {pill.label}
            </span>
          </div>
          <div className="text-xs text-zinc-500">
            {status.bot_id && (
              <>
                Bot ID <code className="text-zinc-400">{status.bot_id}</code> ·{' '}
              </>
            )}
            Token <code className="text-zinc-400">{status.token_hint ?? '—'}</code>
          </div>
          {h === 'unreachable' && status.bot_error && (
            <div className="text-xs text-amber-300/80">{status.bot_error}</div>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {status.invite_url && (
            <a
              href={status.invite_url}
              target="_blank"
              rel="noreferrer"
              className="px-3 py-1.5 border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 rounded text-xs font-medium"
            >
              Invite to a server
            </a>
          )}
          {!formOpen && (
            <button
              onClick={() => {
                setNotice(null);
                setOpen(true);
              }}
              className="px-3 py-1.5 border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 rounded text-xs font-medium"
            >
              Replace token
            </button>
          )}
        </div>
      </div>

      {notice && (
        <div className="rounded border border-emerald-900/60 bg-emerald-950/30 text-emerald-200 px-3 py-2 text-xs space-y-2">
          <div>{notice.text}</div>
          {notice.inviteUrl && (
            <a href={notice.inviteUrl} target="_blank" rel="noreferrer" className="underline">
              Invite the new bot to a server →
            </a>
          )}
        </div>
      )}

      {formOpen && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit(false);
          }}
          className="space-y-3 border-t border-zinc-800 pt-4"
        >
          <p className="text-zinc-400 text-xs">
            Get a new token in the{' '}
            <a href={portalUrl} target="_blank" rel="noreferrer" className="underline hover:text-zinc-200">
              Discord Developer Portal
            </a>{' '}
            (your app → Bot → Reset Token) and paste it here. Discord shows a token only once, and
            this page never shows it again either. Owner, allowed users, channel modes and
            conversations are kept.
          </p>
          <div className="flex gap-2 flex-wrap">
            <input
              type="password"
              autoComplete="off"
              autoFocus={open}
              value={token}
              onChange={(e) => {
                setToken(e.target.value);
                setPendingSwitch(null);
              }}
              disabled={busy}
              placeholder="paste the new bot token…"
              aria-label="New bot token"
              className="flex-1 min-w-[220px] bg-zinc-950 border border-zinc-700 rounded px-3 py-2 text-xs font-mono text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-blue-600"
            />
            {!pendingSwitch && (
              <button
                type="submit"
                disabled={busy || !token.trim()}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed rounded text-xs font-medium"
              >
                {busy ? 'Checking…' : 'Replace token'}
              </button>
            )}
            {h !== 'rejected' && (
              <button
                type="button"
                onClick={close}
                disabled={busy}
                className="px-3 py-2 border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 rounded text-xs font-medium disabled:opacity-50"
              >
                Cancel
              </button>
            )}
          </div>

          {pendingSwitch && (
            <div className="rounded border border-amber-900/60 bg-amber-950/30 text-amber-100 px-3 py-3 text-xs space-y-2">
              <div className="font-medium">
                This token belongs to a different bot: @{pendingSwitch.username}, not {botName(status)}.
              </div>
              <div className="text-amber-200/70">
                Nothing has changed yet. If you only reset the token, you copied it from another app
                — paste the right one. Switching bots keeps the owner, allowed users, channel modes
                and conversations; the new bot has to be invited to your servers, and DMs go to the
                new bot from then on.
              </div>
              <button
                type="button"
                onClick={() => submit(true)}
                disabled={busy}
                className="px-3 py-1.5 bg-amber-600 hover:bg-amber-500 text-white rounded text-xs font-medium disabled:opacity-50"
              >
                {busy ? 'Switching…' : `Switch the relay to @${pendingSwitch.username}`}
              </button>
            </div>
          )}

          {error && <p className="text-red-400 text-xs">{error}</p>}
        </form>
      )}
    </div>
  );
}
