# Remove WhatsApp Agents API

Every step is idempotent, so it is safe to re-run.

## 1. Remove the adapter

Delete the self-registration import from `src/channels/index.ts` (skip if already gone):

```typescript
import './whatsapp-agent.js';
```

Then delete the copied adapter and its tests:

```bash
rm -f src/channels/whatsapp-agent.ts src/channels/whatsapp-agent.test.ts src/channels/whatsapp-agent-registration.test.ts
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
