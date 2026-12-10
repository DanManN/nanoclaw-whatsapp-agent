# Remove WhatsApp Agents API

Every step is idempotent, so it is safe to re-run.

## 1. Remove the adapter

Delete the self-registration import from `src/channels/index.ts` (skip if already gone):

```typescript
import './whatsapp-agent.js';
```

Remove the turn-ended hook from the agent-runner, then delete the copied adapter, its tests and the hook script:

```bash
node scripts/whatsapp-agent-hooks.mjs remove
rm -f src/channels/whatsapp-agent.ts src/channels/whatsapp-agent.test.ts src/channels/whatsapp-agent-registration.test.ts scripts/whatsapp-agent-hooks.mjs
```

## 2. Remove credentials and state

Remove the `WHATSAPP_AGENT_*` lines from `.env`:

```bash
WHATSAPP_AGENT_API_KEY
WHATSAPP_AGENT_BASE_URL
```

Then delete the poll state:

```bash
rm -rf data/whatsapp-agent
```

## 3. Rebuild and restart

```bash
pnpm run build
bash setup/lib/restart.sh
```

To revoke the key itself, regenerate or delete it in WhatsApp: the agent chat > Chat info > API key.
