# nanoclaw-whatsapp-agent

A NanoClaw skill, `/add-whatsapp-agent`, that adds a WhatsApp **Agents API** channel: the personal agent you create in WhatsApp under Settings > Agents. NanoClaw long-polls the agent's updates with its API key and replies as the agent. It is not Baileys (no QR pairing) and not the Meta Cloud API (no business number or webhook). Only you, the agent's creator, can message it.

The repo root is the skill folder. The adapter and its tests are in `payload/src/channels/`, and `SKILL.md` copies them into your install.

## Requirements

- An existing NanoClaw install (git checkout of [qwibitai/nanoclaw](https://github.com/qwibitai/nanoclaw)) with its service running.
- Verified on NanoClaw `main` at `0a941862` (2026-12-08). Older checkouts are untested. Check yours:

```bash
git -C ~/nanoclaw merge-base --is-ancestor 0a941862 HEAD && echo ok
```

## How it copies the code

`SKILL.md` uses the plain `nc:copy` directive with `payload/... -> src/...` lines, the same as `add-codex` and `add-opencode`. Per NanoClaw's `docs/skill-directives.md` and `scripts/skill-apply.ts`, a `copy` without `from-branch:` reads its source relative to the skill directory. That works for a channel skill as well as a provider skill, so no engine change and no `channels` branch are needed.

## Install

```bash
cd ~/nanoclaw
git clone <this-repo-url> .claude/skills/add-whatsapp-agent
echo ".claude/skills/add-whatsapp-agent/" >> .git/info/exclude   # keeps the checkout clean for NanoClaw's updater
```

Get the key: in WhatsApp, open **Settings > Agents** and create an agent for NanoClaw. Then open the agent chat > **Chat info > API key** and copy the key. Use a key nothing else polls with, such as opencode-whatsapp; a second poller makes the first one stop with HTTP 409.

Apply the skill with either of these:

- In Claude Code in `~/nanoclaw`, run `/add-whatsapp-agent`.
- From a terminal, run the command below. It prompts for the key with masked input:

```bash
cd ~/nanoclaw
pnpm exec tsx setup/lib/skill-driver.ts .claude/skills/add-whatsapp-agent
```

Either way, the skill:

1. copies the adapter;
2. appends `import './whatsapp-agent.js';` to `src/channels/index.ts`;
3. builds and runs the two channel tests;
4. writes `WHATSAPP_AGENT_API_KEY` to `.env`;
5. restarts the service;
6. commits the changed files as `setup: apply add-whatsapp-agent`. Set `NANOCLAW_SETUP_COMMIT=0` to skip this commit.

Check that it started:

```bash
grep "WhatsApp Agent" logs/nanoclaw.log | tail -5    # expect: WhatsApp Agent channel connected
```

## Wire yourself as owner

Send `hi` to the agent in WhatsApp. You should see blue ticks; that read receipt is how the platform confirms you are the creator. The message itself is dropped until you are wired. Then run:

```bash
cd ~/nanoclaw
FROM=$(jq -r .creator data/whatsapp-agent/state.json); echo "$FROM"
pnpm exec tsx scripts/init-first-agent.ts \
  --channel whatsapp-agent \
  --user-id "whatsapp-agent:$FROM" \
  --platform-id "$FROM" \
  --display-name "Dan" \
  --agent-name "Andy"
```

Alternatively, run `/init-first-agent` in Claude Code with channel `whatsapp-agent`, user id `whatsapp-agent:$FROM` and platform id `$FROM`. The welcome message should arrive in the agent chat. To wire this chat to an existing agent group instead, use `/manage-channels`.

## What to send and check

- `what is 2+2?` should get a typing indicator, then a reply.
- `reply with a **bold** heading` should come back with WhatsApp `*bold*` formatting.
- `send me a 6000 character essay` should arrive as `(1/2)` and `(2/2)`, about 5 s apart.
- Photos and reactions are ignored, because the channel is text only.
- Restart persistence: after `bash setup/lib/restart.sh`, the next message should be answered once, with no replay of old messages.

Logs and DB:

```bash
grep "WhatsApp Agent" logs/nanoclaw.log | tail -20
tail -n 50 logs/nanoclaw.error.log
pnpm exec tsx scripts/q.ts data/v2.db "SELECT id, platform_id, is_group, unknown_sender_policy FROM messaging_groups WHERE channel_type='whatsapp-agent'"
ncl wirings list --json
```

These log lines mean something is wrong:

- `API key rejected`: the key was regenerated. Update `.env` and restart.
- `another poller replaced this one (409)`: something else is polling with the same key.
- `poll error; backing off`
- `send rejected`
- `not_member`: you are not wired yet.

## Remove

Run the steps in `REMOVE.md`. On macOS:

```bash
cd ~/nanoclaw
sed -i '' "/^import '.\/whatsapp-agent.js';$/d" src/channels/index.ts
rm -f src/channels/whatsapp-agent.ts src/channels/whatsapp-agent.test.ts src/channels/whatsapp-agent-registration.test.ts
sed -i '' '/^WHATSAPP_AGENT_API_KEY=/d; /^WHATSAPP_AGENT_BASE_URL=/d' .env
rm -rf data/whatsapp-agent
pnpm run build
bash setup/lib/restart.sh
rm -rf .claude/skills/add-whatsapp-agent      # the skill itself
```

If the setup commit was kept, these deletions show in `git status`; commit them or `git revert` that commit. Finally, revoke the key in WhatsApp under the agent chat > Chat info > API key, or delete the agent.

## Verified

I tested on a Linux dev host with a fake key and no WhatsApp endpoint contacted. Setup: a fresh worktree of NanoClaw `0a941862`, with this repo cloned into `.claude/skills/add-whatsapp-agent`.

- **Apply:** `skill-driver.ts` applied every step except restart, which failed because that host has no service installed.
- **Build, typecheck and tests after apply:** build and typecheck passed. 354 tests passed across the two channel tests, `skill-conformance`, `skill-directives` and `repo-hygiene`. The conformance suite picks up the untracked cloned skill by directory scan, and its 9 `add-whatsapp-agent` cases pass.
- **Remove:** after the `REMOVE.md` steps, `git status` showed only the skill folder, and `.env` was empty.

Not verified: the real WhatsApp API, macOS, and everything from the first real message on.
