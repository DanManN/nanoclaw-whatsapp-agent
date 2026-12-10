#!/usr/bin/env node
// Insert (or remove) the agent-runner hook that tells the host a turn ended.
//
// The container knows for sure when a turn ends (the provider's `result`
// event); the host does not. This hook writes a `turn_ended` system row at
// that point, which the host's delivery loop hands to the handler the
// whatsapp-agent adapter registers. Idempotent: re-running replaces the block.
//
// Usage: node scripts/whatsapp-agent-hooks.mjs apply|remove
import { readFileSync, writeFileSync } from 'node:fs';

const FILE = 'container/agent-runner/src/poll-loop.ts';
const ANCHOR = '        } else archivePrompts.shift();\n';
const START = '        // MODULE-HOOK:whatsapp-agent-turn-ended:start\n';
const END = '        // MODULE-HOOK:whatsapp-agent-turn-ended:end\n';
const BLOCK =
  START +
  '        // Tell the host this turn is over, unless a corrective retry of it runs next.\n' +
  '        if (routing.platformId && !(queuedTurns[0]?.unwrappedNudged || queuedTurns[0]?.taskBlockNudged)) {\n' +
  '          await writeMessageOut({\n' +
  '            id: generateId(),\n' +
  "            kind: 'system',\n" +
  '            content: JSON.stringify({\n' +
  "              action: 'turn_ended',\n" +
  '              platformId: routing.platformId,\n' +
  '              channelType: routing.channelType,\n' +
  '              inReplyTo: routing.inReplyTo,\n' +
  '            }),\n' +
  '          });\n' +
  '        }\n' +
  END;

const mode = process.argv[2];
let src = readFileSync(FILE, 'utf8');
const start = src.indexOf(START);
if (start !== -1) {
  const end = src.indexOf(END, start);
  if (end === -1) throw new Error(`${FILE}: hook start marker without end marker`);
  src = src.slice(0, start) + src.slice(end + END.length);
}
if (mode === 'apply') {
  const at = src.indexOf(ANCHOR);
  if (at === -1 || src.indexOf(ANCHOR, at + 1) !== -1) {
    throw new Error(`${FILE}: anchor not found exactly once; NanoClaw changed, update this script`);
  }
  src = src.slice(0, at + ANCHOR.length) + BLOCK + src.slice(at + ANCHOR.length);
} else if (mode !== 'remove') {
  throw new Error('usage: whatsapp-agent-hooks.mjs apply|remove');
}
writeFileSync(FILE, src);
