#!/usr/bin/env node
// Insert (or remove) the agent-runner hooks that tell the host a turn ended.
//
// The container knows for sure when a turn ends (the provider's `result`
// event); the host does not. These hooks write a `turn_ended` system row at
// that point, which the host's delivery loop hands to the handler the
// whatsapp-agent adapter registers. The row names the newest inbound message
// the agent has taken so far and whether any turn is still queued, so the
// adapter can tell when every message it saw has been answered.
// Idempotent: re-running replaces the blocks.
//
// Usage: node scripts/whatsapp-agent-hooks.mjs apply|remove
import { readFileSync, writeFileSync } from 'node:fs';

const FILE = 'container/agent-runner/src/poll-loop.ts';

const marker = (name, indent, edge) => `${indent}// MODULE-HOOK:whatsapp-agent-${name}:${edge}\n`;

const HOOKS = [
  {
    // processQuery scope: the newest message the agent has taken, starting with the opening batch.
    name: 'last-taken',
    anchor: '  // A retry is another provider input, behind any follow-ups already pushed.\n',
    before: true,
    indent: '  ',
    body: ['let lastTakenId = initialBatchIds[initialBatchIds.length - 1] ?? null;'],
  },
  {
    // Follow-ups pushed into the open query (ids are in arrival order).
    name: 'follow-up-taken',
    anchor: '        log(`Pushing ${keep.length} follow-up message(s) into active query`);\n',
    indent: '        ',
    body: ['lastTakenId = keptIds[keptIds.length - 1] ?? lastTakenId;'],
  },
  {
    // End of a turn. `idle` is false while another turn (a follow-up or a retry) is queued.
    name: 'turn-ended',
    anchor: '        } else archivePrompts.shift();\n',
    indent: '        ',
    body: [
      'if (routing.platformId) {',
      '  await writeMessageOut({',
      '    id: generateId(),',
      "    kind: 'system',",
      '    content: JSON.stringify({',
      "      action: 'turn_ended',",
      '      platformId: routing.platformId,',
      '      channelType: routing.channelType,',
      '      lastId: lastTakenId,',
      '      idle: queuedTurns.length === 0,',
      '    }),',
      '  });',
      '}',
    ],
  },
];

const mode = process.argv[2];
if (mode !== 'apply' && mode !== 'remove') throw new Error('usage: whatsapp-agent-hooks.mjs apply|remove');

let src = readFileSync(FILE, 'utf8');
for (const h of HOOKS) {
  const start = marker(h.name, h.indent, 'start');
  const end = marker(h.name, h.indent, 'end');
  const at = src.indexOf(start);
  if (at === -1) continue;
  const stop = src.indexOf(end, at);
  if (stop === -1) throw new Error(`${FILE}: ${h.name} start marker without end marker`);
  src = src.slice(0, at) + src.slice(stop + end.length);
}
if (mode === 'apply') {
  for (const h of HOOKS) {
    const at = src.indexOf(h.anchor);
    if (at === -1 || src.indexOf(h.anchor, at + 1) !== -1) {
      throw new Error(`${FILE}: ${h.name} anchor not found exactly once; NanoClaw changed, update this script`);
    }
    const block =
      marker(h.name, h.indent, 'start') +
      h.body.map((l) => `${h.indent}${l}\n`).join('') +
      marker(h.name, h.indent, 'end');
    const pos = h.before ? at : at + h.anchor.length;
    src = src.slice(0, pos) + block + src.slice(pos);
  }
}
writeFileSync(FILE, src);
