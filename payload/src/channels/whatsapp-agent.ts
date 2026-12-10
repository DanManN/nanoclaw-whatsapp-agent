/**
 * WhatsApp Agents API channel adapter (native, no Chat SDK).
 *
 * The personal-agent API from WhatsApp app > Settings > Agents: one API key per
 * agent, inbound by long-poll (GET /updates), outbound by POST /messages. Not
 * Baileys/linked-device and not the Meta Business Cloud API: no business
 * number, no public webhook. Only the agent's creator can message it; the
 * platform answers a read receipt (POST /statuses) with 403 for anyone else,
 * which is how this adapter verifies the sender before routing.
 *
 * Client logic (endpoints, auth header, long-poll loop, message shapes,
 * pacing, backoff) follows DanManN/opencode-whatsapp src/index.ts, which cites
 * the WhatsApp Agent Platform Developer Manual v1.
 *
 * Self-registers on import.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { DATA_DIR } from '../config.js';
import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import type { ChannelAdapter, ChannelDefaults, ChannelSetup, OutboundMessage } from './adapter.js';
import { registerChannelAdapter } from './channel-registry.js';
import { registerDeliveryAction } from '../delivery.js';
import { unguarded } from '../guard/index.js';

const DEFAULT_BASE_URL = 'https://api.whatsapp.com/agent/v1';
const MAX_TEXT = 4096; // platform cap per text message
const CHUNK = 3900; // leave room for the "(i/n)" suffix

export interface WhatsAppAgentConfig {
  apiKey: string;
  baseUrl: string;
  /** JSON file holding { offset, creator } across restarts. */
  statePath: string;
  /** 12 sends/min and 12 statuses/min per agent. */
  sendIntervalMs?: number;
  /** 15 polls/min per agent. */
  pollFloorMs?: number;
  /** How often typing is re-shown while waiting on a reply; the indicator lasts ~25s. */
  typingRefreshMs?: number;
  /** The agent-runner turn-ended hook is installed, so typing waits for `turn_ended` from the first turn. */
  turnHookInstalled?: boolean;
  /** Long-poll timeout, 0-25 s. */
  pollTimeoutSec?: number;
}

interface WaMessage {
  from: string;
  id: string;
  timestamp?: string;
  type: string;
  text?: { body?: string };
  image?: WaMedia;
  document?: WaMedia;
  audio?: WaMedia;
  video?: WaMedia;
  sticker?: WaMedia;
}

/** Inbound media, Cloud API shape: `{ id, mime_type, sha256 (base64), caption?, filename? }`. */
interface WaMedia {
  id?: string;
  mime_type?: string;
  sha256?: string;
  caption?: string;
  filename?: string;
}

const MEDIA_TYPES = ['image', 'document', 'audio', 'video', 'sticker'] as const;
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
/** Media URLs the API hands back may point at Meta's CDN; the key is only sent to these hosts. */
const MEDIA_AUTH_HOSTS = /(^|\.)(whatsapp\.com|whatsapp\.net|fbsbx\.com|fbcdn\.net|facebook\.com)$/;

interface State {
  offset?: number;
  creator?: string; // learned from a verified inbound message
}

interface ApiResponse {
  status: number;
  json: any;
  retryAfter: number;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

/** The API key goes in every request, so only https (or a loopback test server) is allowed. */
export function resolveBaseUrl(raw: string | undefined): string {
  const url = new URL(raw || DEFAULT_BASE_URL);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error(`refusing non-https WhatsApp base URL: ${url.origin}`);
  }
  return url.toString().replace(/\/$/, '');
}

/** Markdown -> WhatsApp formatting (*bold*, _italic_, ~strike~). */
export function toWhatsApp(md: string): string {
  return md
    .split(/(```[\s\S]*?```)/g)
    .map((part) => {
      if (part.startsWith('```')) return part.replace(/^```[\w+-]*\n/, '```\n');
      return part
        .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
        .replace(/\*\*(.+?)\*\*/g, '*$1*')
        .replace(/__(.+?)__/g, '_$1_')
        .replace(/~~(.+?)~~/g, '~$1~')
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)');
    })
    .join('');
}

/** Split on paragraph, then line, then hard boundaries. */
export function chunk(text: string, size = CHUNK): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n\n', size);
    if (cut < size / 2) cut = rest.lastIndexOf('\n', size);
    if (cut < size / 2) cut = size;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

/** The live adapter's turn_ended handler (one adapter per install). */
let onTurnEnded: ((content: Record<string, unknown>) => Promise<void>) | null = null;

export function createWhatsAppAgentAdapter(config: WhatsAppAgentConfig): ChannelAdapter {
  const sendInterval = config.sendIntervalMs ?? 5100;
  const pollFloor = config.pollFloorMs ?? 4100;
  const pollTimeout = Math.min(Math.max(config.pollTimeoutSec ?? 25, 0), 25);

  let setup: ChannelSetup | null = null;
  let abort = new AbortController();
  let loop: Promise<void> | null = null;
  let connected = false;
  let state: State = {};
  let chain: Promise<unknown> = Promise.resolve();
  let lastSend = 0;
  let lastStatus = 0;
  const seen = new Set<string>();
  const lastInbound = new Map<string, string>(); // platformId -> last inbound message id (for typing)
  // The indicator lasts ~25s and statuses are rate limited, so refresh every 15s rather than on every
  // host tick: ~10s of slack lets a skipped or failed refresh retry (1s ticks) before the dots expire.
  const TYPING_REFRESH_MS = config.typingRefreshMs ?? 15000;
  const lastTyping = new Map<string, number>(); // platformId -> when typing was last shown
  // Chats whose turn is still running. The host stops typing once the agent's
  // heartbeat is ~6s stale (long tool calls, slow first token), so keep it on
  // here until the agent-runner hook reports `turn_ended` (see
  // scripts/whatsapp-agent-hooks.mjs). Without the hook (not found at startup
  // and no `turn_ended` seen yet), a delivered reply ends the wait instead.
  const awaitingReply = new Set<string>();
  const replied = new Set<string>(); // chats sent something since their last inbound
  let turnSignals = config.turnHookInstalled ?? false;
  let keepalive: NodeJS.Timeout | null = null;
  // Routing awaits the container wake (up to a minute on a cold start); run it
  // in order but off the poll loop so the next message is still read promptly.
  let routing: Promise<void> = Promise.resolve();

  function load(): State {
    try {
      return JSON.parse(readFileSync(config.statePath, 'utf8'));
    } catch {
      return {};
    }
  }

  function save(): void {
    mkdirSync(path.dirname(config.statePath), { recursive: true, mode: 0o700 });
    const tmp = config.statePath + '.tmp';
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, config.statePath);
  }

  async function call(method: string, p: string, body?: unknown, signal?: AbortSignal): Promise<ApiResponse> {
    const res = await fetch(config.baseUrl + p, {
      method,
      signal,
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const raw = res.status === 204 ? '' : await res.text();
    let json: any;
    try {
      json = raw ? JSON.parse(raw) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, json, retryAfter: Number(res.headers.get('retry-after')) || 0 };
  }

  /** GET raw bytes; the key only goes to the API itself or Meta hosts. */
  async function fetchBytes(url: string): Promise<{ status: number; type: string; bytes?: Buffer }> {
    const u = new URL(url);
    const auth =
      u.origin === new URL(config.baseUrl).origin || (u.protocol === 'https:' && MEDIA_AUTH_HOSTS.test(u.hostname));
    const res = await fetch(url, auth ? { headers: { Authorization: `Bearer ${config.apiKey}` } } : {});
    const type = res.headers.get('content-type') ?? '';
    if (!res.ok) return { status: res.status, type };
    if (Number(res.headers.get('content-length')) > MAX_MEDIA_BYTES) return { status: 413, type };
    const bytes = Buffer.from(await res.arrayBuffer());
    return bytes.length > MAX_MEDIA_BYTES ? { status: 413, type } : { status: res.status, type, bytes };
  }

  /**
   * Download inbound media by id. The Agents API manual is not public, so this
   * tries the Cloud API's routes under the agent base URL: the lookup answers
   * either the bytes or JSON with a short-lived `url`. Bytes are checked against
   * the message's sha256. Every failed attempt is logged.
   */
  async function downloadMedia(media: WaMedia): Promise<Buffer | null> {
    const id = encodeURIComponent(media.id ?? '');
    const tried: string[] = [];
    for (const p of [`/media/${id}`, `/${id}`]) {
      try {
        let r = await fetchBytes(config.baseUrl + p);
        tried.push(`${p} -> ${r.status}`);
        if (r.bytes && (r.type.includes('json') || r.bytes[0] === 0x7b)) {
          const url = JSON.parse(r.bytes.toString('utf8'))?.url; // Cloud API style lookup: { url, mime_type, ... }
          if (typeof url !== 'string') continue;
          r = await fetchBytes(url);
          tried.push(`url -> ${r.status}`);
        }
        if (!r.bytes) continue;
        const sha = createHash('sha256').update(r.bytes).digest('base64');
        if (media.sha256 && sha !== media.sha256) {
          tried.push(`sha256 mismatch (${r.type}, ${r.bytes.length} bytes)`);
          continue;
        }
        log.info('WhatsApp Agent: media downloaded', { route: p, bytes: r.bytes.length });
        return r.bytes;
      } catch (err) {
        tried.push(`${p} -> ${String(err)}`);
      }
    }
    log.warn('WhatsApp Agent: media download failed', { tried, media: JSON.stringify(media) });
    return null;
  }

  /** Read receipt, optionally with typing. Resolves to the HTTP status, 0 on network error, -1 when skipped. */
  async function markRead(messageId: string, typing: boolean, wait: boolean): Promise<number> {
    const gap = lastStatus + sendInterval - Date.now();
    if (gap > 0) {
      if (!wait) return -1;
      await sleep(gap);
    }
    lastStatus = Date.now();
    const body: Record<string, unknown> = { messaging_product: 'whatsapp', status: 'read', message_id: messageId };
    if (typing) body.typing_indicator = { type: 'text' };
    try {
      return (await call('POST', '/statuses', body)).status;
    } catch {
      return 0;
    }
  }

  /** Paced send of one text message. Resolves to the wamid; undefined on a network error (may have been sent). */
  async function sendNow(to: string, text: string): Promise<string | undefined> {
    const body = { messaging_product: 'whatsapp', to, type: 'text', text: { body: text.slice(0, MAX_TEXT) } };
    for (let attempt = 0; attempt < 4; attempt++) {
      const gap = lastSend + sendInterval - Date.now();
      if (gap > 0) await sleep(gap);
      lastSend = Date.now();
      let res: ApiResponse;
      try {
        res = await call('POST', '/messages', body);
      } catch (err) {
        // Connection reset / timeout: unknown whether it was sent; don't risk a duplicate.
        log.warn('WhatsApp Agent: send failed (network); not retrying', { err });
        return undefined;
      }
      if (res.status >= 200 && res.status < 300) return res.json?.messages?.[0]?.id;
      if (res.status === 429 || res.status === 503) {
        await sleep(Math.max(res.retryAfter * 1000, sendInterval * 2 ** attempt));
        continue;
      }
      throw new Error(`WhatsApp Agent send rejected: HTTP ${res.status} code=${res.json?.error?.code ?? '?'}`);
    }
    throw new Error('WhatsApp Agent send failed: rate limited');
  }

  /** Serialized so pacing holds across concurrent deliveries. */
  function send(to: string, text: string): Promise<string | undefined> {
    const job = chain.then(() => sendNow(to, text));
    chain = job.catch(() => undefined);
    return job;
  }

  /** The platform only lets the creator message the agent; a read receipt confirms it (403 otherwise). */
  async function verifySender(m: WaMessage): Promise<boolean> {
    const status = await markRead(m.id, true, true);
    if (status === 200) {
      if (state.creator !== m.from) {
        state.creator = m.from;
        save();
      }
      return true;
    }
    if (status === 403) log.warn('WhatsApp Agent: dropped message from a sender that is not the agent creator');
    else if (m.from === state.creator)
      return true; // receipt failed transiently; sender already verified
    else log.warn('WhatsApp Agent: could not verify sender; message dropped', { status });
    return false;
  }

  async function handleMessage(m: WaMessage): Promise<void> {
    const kind = (MEDIA_TYPES as readonly string[]).includes(m.type) ? (m.type as (typeof MEDIA_TYPES)[number]) : null;
    const media = kind ? m[kind] : undefined;
    if (m.type !== 'text' && !media?.id) {
      // reactions, contacts, locations: not supported yet. Log the shape so support can be built against it.
      log.info('WhatsApp Agent: unsupported message type, dropped', { type: m.type, message: JSON.stringify(m) });
      return;
    }
    const text = (media ? (media.caption ?? '') : (m.text?.body ?? '')).trim();
    if ((!text && !media) || !setup) return;
    if (!(await verifySender(m))) return;
    // Same shape namespacedPlatformId() gives init-first-agent / ncl, or the router misses the wiring.
    const platformId = `whatsapp-agent:${m.from}`;
    lastInbound.set(platformId, m.id);
    lastTyping.set(platformId, Date.now()); // verifySender's receipt already showed typing
    if (!awaitingReply.has(platformId)) log.info('WhatsApp Agent: typing on, waiting for reply', { platformId });
    awaitingReply.add(platformId);
    replied.delete(platformId);
    const s = setup;
    routing = routing.then(async () => {
      try {
        // Downloaded here, in order and off the poll loop; the host saves `data` to the session inbox.
        let body = text;
        let attachments: Record<string, unknown>[] | undefined;
        if (media && kind) {
          const bytes = await downloadMedia(media);
          if (bytes) {
            attachments = [
              {
                type: kind,
                name: media.filename,
                mimeType: media.mime_type,
                size: bytes.length,
                data: bytes.toString('base64'),
              },
            ];
          } else {
            body =
              `${text}\n[The user sent ${kind === 'image' ? 'an image' : `a ${kind}`}, but it could not be downloaded.]`.trim();
          }
        }
        s.onMetadata(platformId, 'WhatsApp Agent', false);
        await s.onInbound(platformId, null, {
          id: m.id,
          kind: 'chat',
          content: {
            text: body,
            attachments,
            sender: m.from,
            senderId: `whatsapp-agent:${m.from}`,
            senderName: m.from,
          },
          timestamp: m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : new Date().toISOString(),
          isMention: true,
          isGroup: false,
        });
      } catch (err) {
        log.error('WhatsApp Agent: failed to route message', { err });
      }
    });
  }

  /**
   * The agent-runner reports a finished turn. `lastId` is the newest inbound
   * message the agent has taken (its id plus `:<agent group>`), `idle` is false
   * while another turn is queued. Only when the agent is idle and has taken our
   * latest message is that message answered; otherwise a later turn reports.
   */
  async function turnEnded(content: Record<string, unknown>): Promise<void> {
    const platformId = content.platformId;
    if (content.channelType !== 'whatsapp-agent' || typeof platformId !== 'string') return;
    turnSignals = true;
    const last = String(content.lastId ?? '').replace(/:[^:]*$/, '');
    if (content.idle !== true || !awaitingReply.has(platformId) || lastInbound.get(platformId) !== last) return;
    awaitingReply.delete(platformId);
    if (replied.has(platformId)) {
      log.info('WhatsApp Agent: turn ended, typing off', { platformId });
      return;
    }
    log.info('WhatsApp Agent: turn ended without a reply', { platformId });
    try {
      await send(platformId.replace(/^whatsapp-agent:/, ''), '(Finished without sending a reply.)');
    } catch (err) {
      log.warn('WhatsApp Agent: could not send the no-reply note', { err });
    }
  }

  /** Refresh typing for every chat still waiting on a reply. */
  function keepTyping(): void {
    for (const platformId of awaitingReply) {
      const id = lastInbound.get(platformId);
      if (!id || Date.now() - (lastTyping.get(platformId) ?? 0) < TYPING_REFRESH_MS) continue;
      const since = Date.now() - (lastTyping.get(platformId) ?? 0);
      void markRead(id, true, false).then((status) => {
        if (status === 200) lastTyping.set(platformId, Date.now());
        else if (status === -1)
          log.info('WhatsApp Agent: typing refresh skipped (status rate limit), retrying', { platformId, since });
        else log.warn('WhatsApp Agent: typing refresh failed, retrying', { platformId, status, since });
      });
    }
  }

  async function handleUpdates(json: any): Promise<void> {
    for (const entry of json?.entry ?? []) {
      for (const change of entry?.changes ?? []) {
        for (const m of change?.value?.messages ?? []) {
          if (!m?.id || seen.has(m.id)) continue;
          seen.add(m.id);
          if (seen.size > 500) seen.delete(seen.values().next().value!);
          try {
            await handleMessage(m as WaMessage);
          } catch (err) {
            log.error('WhatsApp Agent: failed to handle message', { err });
          }
        }
      }
    }
    if (typeof json?.next_offset === 'number') {
      state.offset = json.next_offset;
      save();
    }
  }

  async function run(signal: AbortSignal): Promise<void> {
    let backoff = 0;
    while (!signal.aborted) {
      const started = Date.now();
      const q = new URLSearchParams({ limit: '50', timeout: String(pollTimeout) });
      if (state.offset !== undefined) q.set('offset', String(state.offset));
      let res: ApiResponse;
      try {
        res = await call('GET', `/updates?${q}`, undefined, signal);
      } catch (err) {
        if (signal.aborted) break;
        backoff = Math.min(Math.max(backoff * 2, 2000), 60000);
        log.warn('WhatsApp Agent: poll failed; backing off', { ms: backoff, err });
        await sleep(backoff, signal);
        continue;
      }
      if (res.status === 200) {
        backoff = 0;
        await handleUpdates(res.json);
      } else if (res.status === 204) {
        backoff = 0; // nothing new; re-poll with the same offset
      } else if (res.status === 409) {
        log.warn('WhatsApp Agent: another poller replaced this one (409); stopping');
        break;
      } else if (res.status === 401 || (res.status === 400 && res.json?.error?.code === 100)) {
        log.error('WhatsApp Agent: API key rejected; regenerate it in the agent chat info > API key');
        break;
      } else {
        backoff = Math.min(Math.max(backoff * 2, res.retryAfter * 1000, 2000), 60000);
        log.warn('WhatsApp Agent: poll error; backing off', { status: res.status, ms: backoff });
        await sleep(backoff, signal);
      }
      const elapsed = Date.now() - started;
      if (elapsed < pollFloor) await sleep(pollFloor - elapsed, signal);
    }
    connected = false;
  }

  return {
    name: 'whatsapp-agent',
    channelType: 'whatsapp-agent',
    supportsThreads: false,
    defaults: WHATSAPP_AGENT_DEFAULTS,

    async setup(cfg: ChannelSetup): Promise<void> {
      setup = cfg;
      onTurnEnded = turnEnded;
      state = load();
      abort = new AbortController();
      connected = true;
      loop = run(abort.signal);
      keepalive = setInterval(keepTyping, Math.min(1000, TYPING_REFRESH_MS));
      keepalive.unref();
      log.info('WhatsApp Agent channel connected');
    },

    async teardown(): Promise<void> {
      abort.abort();
      if (onTurnEnded === turnEnded) onTurnEnded = null;
      if (keepalive) clearInterval(keepalive);
      keepalive = null;
      await loop;
      loop = null;
      connected = false;
      log.info('WhatsApp Agent channel disconnected');
    },

    isConnected(): boolean {
      return connected;
    },

    async deliver(platformId: string, _threadId: string | null, message: OutboundMessage): Promise<string | undefined> {
      const content = message.content as Record<string, unknown> | string | undefined;
      const text = typeof content === 'string' ? content : typeof content?.text === 'string' ? content.text : '';
      if (message.files?.length) {
        log.warn('WhatsApp Agent: outbound files not supported; dropped', { count: message.files.length });
      }
      const parts = chunk(toWhatsApp(text));
      let first: string | undefined;
      for (let i = 0; i < parts.length; i++) {
        const suffix = parts.length > 1 ? `\n(${i + 1}/${parts.length})` : '';
        try {
          const id = await send(platformId.replace(/^whatsapp-agent:/, ''), parts[i] + suffix);
          first ??= id;
          replied.add(platformId);
          lastTyping.delete(platformId); // sending clears the indicator; re-show on the next tick if the turn goes on
          if (!turnSignals && awaitingReply.delete(platformId)) {
            log.info('WhatsApp Agent: reply delivered, typing off', { platformId });
          }
        } catch (err) {
          // Nothing sent yet: let the host retry. Partly sent: a retry would duplicate earlier parts.
          if (i === 0) throw err;
          log.error('WhatsApp Agent: reply partly sent', { sent: i, total: parts.length, err });
          break;
        }
      }
      return first;
    },

    /** ensureUserDm() otherwise uses the bare handle, which would not match the prefixed inbound platformId. */
    async openDM(userHandle: string): Promise<string> {
      return `whatsapp-agent:${userHandle}`;
    },

    async setTyping(platformId: string): Promise<void> {
      const id = lastInbound.get(platformId);
      if (!id || Date.now() - (lastTyping.get(platformId) ?? 0) < TYPING_REFRESH_MS) return;
      if (turnSignals && !awaitingReply.has(platformId)) return; // turn already reported over
      // statuses are rate limited: skip rather than wait; a skipped refresh is retried on the next host tick
      if ((await markRead(id, true, false)) === 200) lastTyping.set(platformId, Date.now());
    },
  };
}

/**
 * One-to-one chat with the agent's creator only (platform-enforced), so DMs
 * always engage and there are no groups. 'strict' matches the other personal
 * accounts (Baileys WhatsApp, Signal): the owner is granted explicitly.
 */
const WHATSAPP_AGENT_DEFAULTS: ChannelDefaults = {
  dm: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'strict' },
  group: { engageMode: 'mention', threads: false, unknownSenderPolicy: 'strict' },
  mentions: 'dm-only',
};

/** True when scripts/whatsapp-agent-hooks.mjs has added its blocks to the agent-runner. */
function turnHookInstalled(): boolean {
  try {
    const src = readFileSync(path.resolve(DATA_DIR, '..', 'container/agent-runner/src/poll-loop.ts'), 'utf8');
    return src.includes('MODULE-HOOK:whatsapp-agent-turn-ended:start');
  } catch {
    return false;
  }
}

// Written by the agent-runner hook (scripts/whatsapp-agent-hooks.mjs) when a turn ends.
registerDeliveryAction(
  'turn_ended',
  async (content) => {
    await onTurnEnded?.(content);
  },
  unguarded('typing and no-reply notice for the agent creator; no state change'),
);

registerChannelAdapter('whatsapp-agent', {
  factory: () => {
    // NOT FOR DEPLOYMENT: self-hosted personal install. The key is read from the
    // install's .env file only (readEnvFile keeps it out of process.env), like
    // every other NanoClaw channel credential.
    const env = readEnvFile(['WHATSAPP_AGENT_API_KEY', 'WHATSAPP_AGENT_BASE_URL']);
    const apiKey = (env.WHATSAPP_AGENT_API_KEY || '').trim();
    if (!apiKey) return null;
    return createWhatsAppAgentAdapter({
      apiKey,
      baseUrl: resolveBaseUrl(process.env.WHATSAPP_AGENT_BASE_URL || env.WHATSAPP_AGENT_BASE_URL),
      statePath: path.join(DATA_DIR, 'whatsapp-agent', 'state.json'),
      turnHookInstalled: turnHookInstalled(),
    });
  },
  defaults: WHATSAPP_AGENT_DEFAULTS,
});
