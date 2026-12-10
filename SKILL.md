---
name: add-whatsapp-agent
description: Add WhatsApp Agents API channel (personal agent, Settings > Agents). Native adapter, long-poll, no business number or webhook.
---

# Add WhatsApp Agents API Channel

Connects NanoClaw to a WhatsApp **personal agent**: the agent you create in the
WhatsApp app under **Settings > Agents**. NanoClaw long-polls the agent's
updates and replies as the agent, using only the agent's API key: not Baileys
(no linked device or QR pairing) and not the Business Cloud API (no business
number, no Meta app, no public webhook). Only the agent's creator, you, can
message it.

The adapter is native: global `fetch` only, no npm dependency.

## Apply

### 1. Copy the adapter and its tests

Copy the adapter from this skill's `payload/` into `src/channels/`
(overwrite: the payload is canonical):

```nc:copy
payload/src/channels/whatsapp-agent.ts -> src/channels/whatsapp-agent.ts
payload/src/channels/whatsapp-agent.test.ts -> src/channels/whatsapp-agent.test.ts
payload/src/channels/whatsapp-agent-registration.test.ts -> src/channels/whatsapp-agent-registration.test.ts
payload/scripts/whatsapp-agent-hooks.mjs -> scripts/whatsapp-agent-hooks.mjs
```

### 2. Register the adapter

Append the self-registration import to the channel barrel (skipped if the line
is already present):

```nc:append to:src/channels/index.ts
import './whatsapp-agent.js';
```

### 3. Add the turn-ended hook

The agent container knows when a turn ends; the host does not. This inserts
three marked blocks into `container/agent-runner/src/poll-loop.ts`: they track
the newest message the agent has taken and, at the end of each turn, write a
`turn_ended` system row naming it and whether another turn is queued. The
adapter handles it to stop the typing indicator once every message is answered,
and tells the user when that turn ended without a reply. The script replaces
its own blocks on re-run and fails if NanoClaw changed the surrounding code. The agent-runner source is mounted into the container, so no
image rebuild is needed; the next container picks it up.

```nc:run effect:refresh
node scripts/whatsapp-agent-hooks.mjs apply
```

### 4. Build and validate

```nc:run effect:build
pnpm run build
```
```nc:run effect:test
pnpm exec vitest run src/channels/whatsapp-agent-registration.test.ts src/channels/whatsapp-agent.test.ts
```

The registration test imports the real barrel and asserts the registry contains
`whatsapp-agent`. The unit test drives the poll loop and sends against a mocked
`fetch`. End-to-end delivery against a real agent is verified manually once the
service runs.

## Credentials

Creating the agent happens in the WhatsApp app, so this step is prose:

1. In WhatsApp, open **Settings > Agents** and create an agent (or open an existing one).
2. Open the agent's chat, then **Chat info > API key**, and copy the key.

```nc:prompt api_key secret
Paste the agent's API key from WhatsApp: the agent chat > Chat info > API key.
```
```nc:env-set
WHATSAPP_AGENT_API_KEY={{api_key}}
```

The key lives only in `.env` (git-ignored). The adapter reads it with
`readEnvFile`, so it is never loaded into `process.env` or passed to agent
containers.

## Restart

```nc:run effect:restart
bash setup/lib/restart.sh
```

## Wiring

Send any message to the agent from your WhatsApp. The adapter checks you are the
creator: the platform answers the read receipt with 403 for anyone else, and
those messages are dropped. The router then auto-creates a `messaging_groups`
row whose `platform_id` is your creator id:

```bash
pnpm exec tsx scripts/q.ts data/v2.db \
  "SELECT id, platform_id FROM messaging_groups WHERE channel_type='whatsapp-agent' ORDER BY created_at DESC LIMIT 5"
```

Pass the `id` to `/init-first-agent` or `/manage-channels`. Like the other
personal-account channels, unknown senders are `strict`, so grant yourself
access (host service running):

```bash
ncl users create --id "whatsapp-agent:<platform_id>" --kind whatsapp-agent --display-name "<name>"
ncl roles grant --user "whatsapp-agent:<platform_id>" --role owner
ncl members add --user "whatsapp-agent:<platform_id>" --group ag-AGENTID
```

## Next Steps

If you're in the middle of `/setup`, return to the setup flow now. Otherwise
wire this channel with `/init-first-agent` (or `/manage-channels`).

## Channel Info

- **type**: `whatsapp-agent`
- **terminology**: one 1:1 chat between you (the agent's creator) and the agent. No groups.
- **platform-id-format**: the creator id the API reports in `from` on inbound messages.
- **how-to-find-id**: send the agent a message, then query `messaging_groups` as above.
- **supports-threads**: no
- **typical-use**: a personal assistant reachable from your own WhatsApp
- **default-isolation**: one agent group per WhatsApp agent (one API key)

### Features

- Text in and out. Markdown is converted to WhatsApp formatting (`*bold*`, `_italic_`, `~strike~`).
- Inbound images, documents, audio, video and stickers are downloaded (via `GET /media/<id>` per the [Agent Platform Developer Manual](https://www.whatsapp.com/developer/WhatsApp-Agent-Platform-Developer-Manual.pdf), checked against the message's sha256) and saved to the session inbox, with the caption as the message text. If a download fails the agent gets the caption and a note instead; `logs/nanoclaw.log` shows `media download failed` with the reason and HTTP status.
- Long replies are split into numbered parts of up to 3,900 characters (platform cap 4,096).
- Typing indicator: sent with the read receipt for your last message and kept on until the agent's turn ends, including through long tool calls and after a mid-turn message. A turn that ends without any reply sends `(Finished without sending a reply.)`. `logs/nanoclaw.log` shows `typing on, waiting for reply`, then `turn ended, typing off` or `turn ended without a reply`.
- Paced to the platform limits: about 12 sends and 12 statuses per minute, and 15 polls per minute.

Not supported: sending reactions (the API rejects them; the agent's `add_reaction` is dropped). Not supported yet: inbound reactions, outbound media (outbound files are logged and dropped), quoted replies.

## Optional configuration

```bash
# API base URL (default https://api.whatsapp.com/agent/v1). Only https, or http on loopback for a test server.
WHATSAPP_AGENT_BASE_URL=https://api.whatsapp.com/agent/v1
```

The poll offset and the verified creator id persist in `data/whatsapp-agent/state.json`.

## Troubleshooting

- **`API key rejected` in `logs/nanoclaw.log`**: the key was revoked or regenerated. Copy the new one from Chat info > API key, update `.env` and restart.
- **`another poller replaced this one (409)`**: something else is polling with the same key (another NanoClaw or an opencode-whatsapp plugin). Only one poller per key works. Stop the other one, then restart NanoClaw.
- **Messages dropped with `not_member`**: grant access as under Wiring.
