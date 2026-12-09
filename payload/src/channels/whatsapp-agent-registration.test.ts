/**
 * Integration test for the whatsapp-agent channel's single reach-in: the
 * self-registration import in the `src/channels/index.ts` barrel. Importing the
 * barrel runs whatsapp-agent.ts's top-level `registerChannelAdapter('whatsapp-agent', …)`;
 * without the import the channel is silently absent.
 *
 * whatsapp-agent is a native adapter with no npm dependency (global fetch only).
 * Importing the barrel is safe: it polls only inside setup(), never at import.
 */
import { describe, it, expect } from 'vitest';

import { getRegisteredChannelNames } from './channel-registry.js';
import './index.js'; // the real barrel — triggers every channel's self-registration

describe('whatsapp-agent channel registration', () => {
  it('registers whatsapp-agent via the channel barrel', () => {
    expect(getRegisteredChannelNames()).toContain('whatsapp-agent');
  });
});
