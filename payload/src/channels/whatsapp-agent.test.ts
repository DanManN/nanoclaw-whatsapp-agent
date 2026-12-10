import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./channel-registry.js', () => ({ registerChannelAdapter: vi.fn() }));
vi.mock('../env.js', () => ({ readEnvFile: vi.fn(() => ({})) }));
vi.mock('../delivery.js', () => ({ registerDeliveryAction: vi.fn() }));
vi.mock('../guard/index.js', () => ({ unguarded: (reason: string) => ({ reason }) }));
vi.mock('../log.js', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { registerDeliveryAction } from '../delivery.js';
import type { ChannelAdapter, ChannelSetup } from './adapter.js';
import { chunk, createWhatsAppAgentAdapter, resolveBaseUrl, toWhatsApp } from './whatsapp-agent.js';

// Registered once at import; captured before any per-test mock reset.
const turnEndedHandler = vi.mocked(registerDeliveryAction).mock.calls.find((c) => c[0] === 'turn_ended')![1];

const BASE = 'https://api.example.test/agent/v1';
const OWNER = 'user:111';

type Route = (url: URL, init: RequestInit) => { status: number; body?: unknown } | Response | undefined;

let routes: Route[];
let calls: { method: string; url: URL; body: any; auth: string }[];
let dir: string;
let adapter: ChannelAdapter | null;

function json(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), { status });
}

/** Fake fetch: records every call; the first matching route answers. Unmatched polls idle until aborted. */
function installFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit) => {
      const url = new URL(input);
      calls.push({
        method: init.method ?? 'GET',
        url,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
        auth: (init.headers as Record<string, string> | undefined)?.Authorization ?? '',
      });
      for (const r of routes) {
        const hit = r(url, init);
        if (hit) return hit instanceof Response ? hit : json(hit.status, hit.body);
      }
      if (url.pathname.endsWith('/updates')) {
        return new Promise<Response>((_, reject) =>
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
        );
      }
      return json(200, {});
    }),
  );
}

/** One poll answers with `messages`, later polls idle. */
function updatesOnce(messages: unknown[], nextOffset = 7): Route {
  let served = false;
  return (url) => {
    if (!url.pathname.endsWith('/updates') || served) return undefined;
    served = true;
    return { status: 200, body: { entry: [{ changes: [{ value: { messages } }] }], next_offset: nextOffset } };
  };
}

function mockSetup() {
  return {
    onInbound: vi.fn(),
    onInboundEvent: vi.fn(),
    onMetadata: vi.fn(),
    onAction: vi.fn(),
  } as unknown as ChannelSetup & Record<string, ReturnType<typeof vi.fn>>;
}

function make() {
  adapter = createWhatsAppAgentAdapter({
    apiKey: 'test-key',
    baseUrl: BASE,
    statePath: path.join(dir, 'state.json'),
    sendIntervalMs: 0,
    pollFloorMs: 0,
  });
  return adapter;
}

const textMsg = (id: string, body: string, from = OWNER) => ({
  id,
  from,
  type: 'text',
  timestamp: '1700000000',
  text: { body },
});

beforeEach(() => {
  routes = [];
  calls = [];
  adapter = null;
  dir = mkdtempSync(path.join(tmpdir(), 'wa-agent-'));
  installFetch();
});

afterEach(async () => {
  await adapter?.teardown();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe('whatsapp-agent inbound', () => {
  it('long-polls /updates with the bearer key and routes a verified text message', async () => {
    routes.push(updatesOnce([textMsg('wamid.1', 'hello')]));
    const setup = mockSetup();
    await make().setup(setup);
    await vi.waitFor(() => expect(setup.onInbound).toHaveBeenCalledTimes(1));

    const poll = calls[0];
    expect(poll.method).toBe('GET');
    expect(poll.url.pathname).toBe('/agent/v1/updates');
    expect(poll.url.searchParams.get('timeout')).toBe('25');
    expect(poll.auth).toBe('Bearer test-key');

    const receipt = calls.find((c) => c.url.pathname.endsWith('/statuses'))!;
    expect(receipt.body).toMatchObject({ messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.1' });

    const [platformId, threadId, msg] = vi.mocked(setup.onInbound).mock.calls[0];
    expect(platformId).toBe(`whatsapp-agent:${OWNER}`); // matches namespacedPlatformId() used by init-first-agent
    expect(threadId).toBeNull();
    expect(msg).toMatchObject({
      id: 'wamid.1',
      kind: 'chat',
      isMention: true,
      isGroup: false,
      timestamp: '2023-11-14T22:13:20.000Z',
      content: { text: 'hello', senderId: `whatsapp-agent:${OWNER}` },
    });
  });

  it('does not re-send typing on every host tick (indicator lasts ~25s; statuses are rate limited)', async () => {
    routes.push(updatesOnce([textMsg('wamid.1', 'hello')]));
    const setup = mockSetup();
    const a = make();
    await a.setup(setup);
    await vi.waitFor(() => expect(setup.onInbound).toHaveBeenCalledTimes(1));
    await a.setTyping!(`whatsapp-agent:${OWNER}`, null);
    expect(calls.filter((c) => c.url.pathname.endsWith('/statuses'))).toHaveLength(1); // only the read receipt
  });

  it('keeps typing on until a reply is delivered, then stops', async () => {
    routes.push(updatesOnce([textMsg('wamid.1', 'hello')]));
    const setup = mockSetup();
    adapter = createWhatsAppAgentAdapter({
      apiKey: 'test-key',
      baseUrl: BASE,
      statePath: path.join(dir, 'state.json'),
      sendIntervalMs: 0,
      pollFloorMs: 0,
      typingRefreshMs: 20,
    });
    await adapter.setup(setup);
    await vi.waitFor(() => expect(setup.onInbound).toHaveBeenCalledTimes(1));
    const typing = () => calls.filter((c) => c.url.pathname.endsWith('/statuses') && c.body.typing_indicator).length;
    await vi.waitFor(() => expect(typing()).toBeGreaterThanOrEqual(3)); // receipt + refreshes, no host calls
    await adapter.deliver(`whatsapp-agent:${OWNER}`, null, { kind: 'chat', content: 'done' });
    const after = typing();
    await new Promise((r) => setTimeout(r, 100));
    expect(typing()).toBe(after);
  });

  it('keeps polling while the host is still routing an earlier message', async () => {
    let n = 0;
    routes.push((url) => {
      if (!url.pathname.endsWith('/updates') || n >= 2) return undefined;
      n++;
      return {
        status: 200,
        body: { entry: [{ changes: [{ value: { messages: [textMsg(`wamid.${n}`, `m${n}`)] } }] }], next_offset: n },
      };
    });
    const setup = mockSetup();
    vi.mocked(setup.onInbound).mockImplementationOnce(() => new Promise(() => {})); // cold-start wake that never ends
    await make().setup(setup);
    await vi.waitFor(() => expect(calls.filter((c) => c.url.pathname.endsWith('/statuses')).length).toBe(2));
    expect(setup.onInbound).toHaveBeenCalledTimes(1); // second is read and receipted, routed in order after the first
  });

  it('persists next_offset and the verified creator, and resumes from the offset', async () => {
    routes.push(updatesOnce([textMsg('wamid.1', 'hi')], 42));
    const setup = mockSetup();
    await make().setup(setup);
    await vi.waitFor(() => expect(calls.filter((c) => c.url.pathname.endsWith('/updates')).length).toBe(2));
    expect(JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8'))).toEqual({ offset: 42, creator: OWNER });
    expect(calls.filter((c) => c.url.pathname.endsWith('/updates'))[1].url.searchParams.get('offset')).toBe('42');
  });

  it('drops a sender the platform rejects (403 on the read receipt)', async () => {
    routes.push(updatesOnce([textMsg('wamid.2', 'spam', 'user:999')]));
    routes.push((url) => (url.pathname.endsWith('/statuses') ? { status: 403 } : undefined));
    const setup = mockSetup();
    await make().setup(setup);
    await vi.waitFor(() => expect(calls.some((c) => c.url.pathname.endsWith('/statuses'))).toBe(true));
    await new Promise((r) => setTimeout(r, 10));
    expect(setup.onInbound).not.toHaveBeenCalled();
  });

  it('ignores non-text messages and duplicate ids', async () => {
    routes.push(
      updatesOnce([
        textMsg('wamid.3', 'once'),
        textMsg('wamid.3', 'once'),
        { id: 'wamid.4', from: OWNER, type: 'reaction', reaction: { emoji: '👍' } },
      ]),
    );
    const setup = mockSetup();
    await make().setup(setup);
    await vi.waitFor(() => expect(calls.filter((c) => c.url.pathname.endsWith('/updates')).length).toBe(2));
    expect(setup.onInbound).toHaveBeenCalledTimes(1);
  });

  it('stops polling on 409 (replaced by another poller) and on 401 (bad key)', async () => {
    for (const status of [409, 401]) {
      calls = [];
      routes = [(url) => (url.pathname.endsWith('/updates') ? { status } : undefined)];
      const a = make();
      await a.setup(mockSetup());
      await vi.waitFor(() => expect(a.isConnected()).toBe(false));
      expect(calls.length).toBe(1);
      await a.teardown();
    }
  });
});

describe('whatsapp-agent inbound media', () => {
  const jpeg = Buffer.from('fake jpeg bytes');
  const sha = createHash('sha256').update(jpeg).digest('base64');
  const imageMsg = (sha256 = sha) => ({
    id: 'wamid.img',
    from: OWNER,
    type: 'image',
    timestamp: '1700000000',
    image: { id: 'c608-uuid', mime_type: 'image/jpeg', sha256, caption: 'Transcribe this' },
  });
  const bytes = () => new Response(jpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } });

  async function routed(msg: unknown) {
    routes.push(updatesOnce([msg]));
    const setup = mockSetup();
    await make().setup(setup);
    await vi.waitFor(() => expect(setup.onInbound).toHaveBeenCalledTimes(1));
    return vi.mocked(setup.onInbound).mock.calls[0][2] as any;
  }

  it('follows the lookup url and passes the image as a base64 attachment with the caption', async () => {
    routes.push((url) =>
      url.pathname === '/agent/v1/media/c608-uuid'
        ? { status: 200, body: { url: 'https://lookaside.fbsbx.com/whatsapp/c608' } }
        : undefined,
    );
    routes.push((url) => (url.hostname === 'lookaside.fbsbx.com' ? bytes() : undefined));
    const msg = await routed(imageMsg());
    expect(msg.content.text).toBe('Transcribe this');
    expect(msg.content.attachments).toEqual([
      { type: 'image', name: undefined, mimeType: 'image/jpeg', size: jpeg.length, data: jpeg.toString('base64') },
    ]);
    expect(calls.find((c) => c.url.hostname === 'lookaside.fbsbx.com')!.auth).toBe('Bearer test-key');
  });

  it('accepts bytes straight from the id route, and does not send the key to other hosts', async () => {
    routes.push((url) => (url.pathname === '/agent/v1/media/c608-uuid' ? { status: 404 } : undefined));
    routes.push((url) =>
      url.pathname === '/agent/v1/c608-uuid' ? { status: 200, body: { url: 'https://cdn.example/x' } } : undefined,
    );
    routes.push((url) => (url.hostname === 'cdn.example' ? bytes() : undefined));
    const msg = await routed(imageMsg());
    expect(msg.content.attachments[0].data).toBe(jpeg.toString('base64'));
    expect(calls.find((c) => c.url.hostname === 'cdn.example')!.auth).toBe('');
  });

  it('routes the caption with a note when the image cannot be downloaded or fails the sha256 check', async () => {
    routes.push((url) => (url.pathname.startsWith('/agent/v1/media/') ? bytes() : undefined));
    const msg = await routed(imageMsg('not-the-hash'));
    expect(msg.content.attachments).toBeUndefined();
    expect(msg.content.text).toBe('Transcribe this\n[The user sent an image, but it could not be downloaded.]');
  });
});

describe('whatsapp-agent turn_ended', () => {
  const turnEnded = (content: Record<string, unknown>) => turnEndedHandler(content as never, {} as never);
  const ended = (id: string, idle = true) => ({
    action: 'turn_ended',
    platformId: `whatsapp-agent:${OWNER}`,
    channelType: 'whatsapp-agent',
    lastId: `${id}:ag-1`,
    idle,
  });
  const typing = () => calls.filter((c) => c.url.pathname.endsWith('/statuses') && c.body.typing_indicator).length;
  const sends = () => calls.filter((c) => c.url.pathname.endsWith('/messages')).map((c) => c.body.text.body as string);

  async function started(messages: unknown[]) {
    routes.push(updatesOnce(messages));
    const setup = mockSetup();
    adapter = createWhatsAppAgentAdapter({
      apiKey: 'test-key',
      baseUrl: BASE,
      statePath: path.join(dir, 'state.json'),
      sendIntervalMs: 0,
      pollFloorMs: 0,
      typingRefreshMs: 20,
    });
    await adapter.setup(setup);
    await vi.waitFor(() => expect(setup.onInbound).toHaveBeenCalledTimes(messages.length));
    return adapter;
  }

  it('keeps typing on after a mid-turn reply and stops it when the turn ends', async () => {
    const a = await started([textMsg('wamid.1', 'hi')]);
    await turnEnded(ended('wamid.0')); // an earlier turn: switches to turn signals, changes nothing
    await a.deliver(`whatsapp-agent:${OWNER}`, null, { kind: 'chat', content: 'checking…' });
    const atReply = typing();
    await vi.waitFor(() => expect(typing()).toBeGreaterThan(atReply)); // still working
    await turnEnded(ended('wamid.1'));
    const atEnd = typing();
    await new Promise((r) => setTimeout(r, 100));
    expect(typing()).toBe(atEnd);
    expect(sends()).toEqual(['checking…']);
  });

  it('re-shows typing on the next tick after a mid-turn message, not after the full refresh interval', async () => {
    routes.push(updatesOnce([textMsg('wamid.1', 'hi')]));
    const setup = mockSetup();
    adapter = createWhatsAppAgentAdapter({
      apiKey: 'test-key',
      baseUrl: BASE,
      statePath: path.join(dir, 'state.json'),
      sendIntervalMs: 0,
      pollFloorMs: 0,
      typingRefreshMs: 5000, // ticks every 1s; without the reset the next refresh would come at ~5s
    });
    await adapter.setup(setup);
    await vi.waitFor(() => expect(setup.onInbound).toHaveBeenCalledTimes(1));
    await turnEnded(ended('wamid.0'));
    await adapter.deliver(`whatsapp-agent:${OWNER}`, null, { kind: 'chat', content: 'checking…' });
    const atSend = typing();
    await vi.waitFor(() => expect(typing()).toBeGreaterThan(atSend), { timeout: 2000, interval: 100 });
  }, 10000);

  it('waits for turn_ended from the first turn when the hook is installed', async () => {
    routes.push(updatesOnce([textMsg('wamid.1', 'hi')]));
    const setup = mockSetup();
    adapter = createWhatsAppAgentAdapter({
      apiKey: 'test-key',
      baseUrl: BASE,
      statePath: path.join(dir, 'state.json'),
      sendIntervalMs: 0,
      pollFloorMs: 0,
      typingRefreshMs: 20,
      turnHookInstalled: true,
    });
    await adapter.setup(setup);
    await vi.waitFor(() => expect(setup.onInbound).toHaveBeenCalledTimes(1));
    await adapter.deliver(`whatsapp-agent:${OWNER}`, null, { kind: 'chat', content: 'first of several' });
    const atSend = typing();
    await vi.waitFor(() => expect(typing()).toBeGreaterThan(atSend)); // no turn_ended seen yet, still typing
  });

  it('tells the user when a turn ends without a reply', async () => {
    await started([textMsg('wamid.1', 'hi')]);
    await turnEnded(ended('wamid.1'));
    expect(sends()).toEqual(['(Finished without sending a reply.)']);
  });

  it('ends the wait when one turn answered several messages', async () => {
    await started([textMsg('wamid.1', 'one'), textMsg('wamid.2', 'two')]); // e.g. both arrived during a cold start
    await turnEnded(ended('wamid.2'));
    expect(sends()).toEqual(['(Finished without sending a reply.)']);
  });

  it('keeps waiting while the latest message is not taken yet or another turn is queued', async () => {
    await started([textMsg('wamid.1', 'one'), textMsg('wamid.2', 'two')]);
    await turnEnded(ended('wamid.1')); // the agent has not taken the second message yet
    await turnEnded(ended('wamid.2', false)); // a follow-up or retry turn is still queued
    expect(sends()).toEqual([]);
    const before = typing();
    await vi.waitFor(() => expect(typing()).toBeGreaterThan(before));
  });
});

describe('whatsapp-agent outbound', () => {
  it('POSTs /messages as WhatsApp text and returns the wamid', async () => {
    routes.push((url) =>
      url.pathname.endsWith('/messages') ? { status: 200, body: { messages: [{ id: 'wamid.out' }] } } : undefined,
    );
    const a = make();
    await a.setup(mockSetup());
    const id = await a.deliver(`whatsapp-agent:${OWNER}`, null, { kind: 'chat', content: { text: '**bold** reply' } });
    expect(id).toBe('wamid.out');
    const send = calls.find((c) => c.url.pathname.endsWith('/messages'))!;
    expect(send.method).toBe('POST');
    expect(send.auth).toBe('Bearer test-key');
    expect(send.body).toEqual({
      messaging_product: 'whatsapp',
      to: OWNER,
      type: 'text',
      text: { body: '*bold* reply' },
    });
  });

  it('openDM returns the same prefixed platform id the inbound path uses', async () => {
    expect(await make().openDM!(OWNER)).toBe(`whatsapp-agent:${OWNER}`);
  });

  it('splits long replies into numbered parts', async () => {
    const a = make();
    await a.setup(mockSetup());
    await a.deliver(OWNER, null, { kind: 'chat', content: 'a'.repeat(3000) + '\n\n' + 'b'.repeat(3000) });
    const bodies = calls.filter((c) => c.url.pathname.endsWith('/messages')).map((c) => c.body.text.body as string);
    expect(bodies).toHaveLength(2);
    expect(bodies[0].endsWith('\n(1/2)')).toBe(true);
    expect(bodies[1].startsWith('b')).toBe(true);
  });

  it('retries 429 and throws on a definite rejection so the host can retry', async () => {
    let n = 0;
    routes.push((url) => (url.pathname.endsWith('/messages') && n++ === 0 ? { status: 429 } : undefined));
    const a = make();
    await a.setup(mockSetup());
    await a.deliver(OWNER, null, { kind: 'chat', content: 'hi' });
    expect(calls.filter((c) => c.url.pathname.endsWith('/messages'))).toHaveLength(2);

    routes = [
      (url) => (url.pathname.endsWith('/messages') ? { status: 400, body: { error: { code: 131000 } } } : undefined),
    ];
    await expect(a.deliver(OWNER, null, { kind: 'chat', content: 'hi' })).rejects.toThrow(/HTTP 400/);
  });
});

describe('whatsapp-agent helpers', () => {
  it('refuses non-https base URLs except loopback', () => {
    expect(resolveBaseUrl(undefined)).toBe('https://api.whatsapp.com/agent/v1');
    expect(resolveBaseUrl('http://127.0.0.1:9999/v1/')).toBe('http://127.0.0.1:9999/v1');
    expect(() => resolveBaseUrl('http://evil.example/v1')).toThrow(/non-https/);
  });

  it('converts markdown and chunks on paragraph boundaries', () => {
    expect(toWhatsApp('# Title\n**b** ~~s~~ [x](https://e.x)')).toBe('*Title*\n*b* ~s~ x (https://e.x)');
    expect(chunk('aaaa\n\nbbbb', 6)).toEqual(['aaaa', 'bbbb']);
  });
});
