// The rung table (S§5.7): chosen by flag, never by trying; `unknown` counts as no.
import {
  CAPABILITY_FLAG_VALUES,
  type CapabilityFlag,
  type EndpointCapabilities,
  type LlmWire,
} from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { chooseRung, type LadderRung } from '../../src/index.ts';
import { caps } from './helpers.ts';

const FLAGS = [
  'supportsJsonSchema',
  'supportsStrictMode',
  'supportsJsonObject',
  'supportsTools',
  'supportsForcedToolChoice',
] as const;
type Flags = { [K in (typeof FLAGS)[number]]: CapabilityFlag };

/** Every combination of the five flags the ladder reads: 3^5 = 243. */
function everyCombination(): Flags[] {
  let out: Partial<Flags>[] = [{}];
  for (const flag of FLAGS) {
    out = out.flatMap((c) => CAPABILITY_FLAG_VALUES.map((v) => ({ ...c, [flag]: v })));
  }
  return out as Flags[];
}

/**
 * The table, row by row: the first row whose `yes` flags are all yes wins. Written out here as the
 * spec states it, not computed the way the implementation does.
 */
type Row = { readonly when: readonly (typeof FLAGS)[number][]; readonly gives: LadderRung };
const CHAT_COMPLETIONS: readonly Row[] = [
  {
    when: ['supportsJsonSchema', 'supportsStrictMode'],
    gives: { rung: 'json_schema', strict: true, forced: false },
  },
  { when: ['supportsJsonObject'], gives: { rung: 'json_object', strict: false, forced: false } },
  {
    when: ['supportsTools', 'supportsForcedToolChoice', 'supportsStrictMode'],
    gives: { rung: 'tool', strict: true, forced: true },
  },
  {
    when: ['supportsTools', 'supportsForcedToolChoice'],
    gives: { rung: 'tool', strict: false, forced: true },
  },
  { when: [], gives: { rung: 'text', strict: false, forced: false } },
];
const MESSAGES: readonly Row[] = [
  { when: ['supportsJsonSchema'], gives: { rung: 'json_schema', strict: true, forced: false } },
  {
    when: ['supportsTools', 'supportsForcedToolChoice', 'supportsStrictMode'],
    gives: { rung: 'tool', strict: true, forced: true },
  },
  {
    when: ['supportsTools', 'supportsForcedToolChoice'],
    gives: { rung: 'tool', strict: false, forced: true },
  },
  {
    when: ['supportsTools', 'supportsStrictMode'],
    gives: { rung: 'tool', strict: true, forced: false },
  },
  { when: ['supportsTools'], gives: { rung: 'tool', strict: false, forced: false } },
  { when: [], gives: { rung: 'text', strict: false, forced: false } },
];

function expected(table: readonly Row[], flags: Flags): LadderRung {
  const row = table.find((r) => r.when.every((f) => flags[f] === 'yes'));
  if (row === undefined) throw new Error('the table has no default row');
  return row.gives;
}

const TABLES: readonly [LlmWire, readonly Row[]][] = [
  ['chat_completions', CHAT_COMPLETIONS],
  ['responses', CHAT_COMPLETIONS],
  ['anthropic_messages', MESSAGES],
];

describe('chooseRung', () => {
  for (const [wire, table] of TABLES) {
    it(`follows the ${wire} table over all 243 flag combinations`, () => {
      for (const flags of everyCombination()) {
        expect({ flags, rung: chooseRung(wire, caps(flags)) }).toEqual({
          flags,
          rung: expected(table, flags),
        });
      }
    });

    it(`reads unknown as no on ${wire}`, () => {
      for (const flags of everyCombination()) {
        const asNo = Object.fromEntries(
          Object.entries(flags).map(([k, v]) => [k, v === 'unknown' ? 'no' : v]),
        ) as Partial<EndpointCapabilities>;
        expect(chooseRung(wire, caps(flags))).toEqual(chooseRung(wire, caps(asNo)));
      }
    });
  }

  it('gives the text rung to an endpoint never probed', () => {
    for (const [wire] of TABLES) {
      expect(chooseRung(wire, caps())).toEqual({ rung: 'text', strict: false, forced: false });
    }
  });

  it('never gives the json_object rung on the Messages wire', () => {
    for (const flags of everyCombination()) {
      expect(chooseRung('anthropic_messages', caps(flags)).rung).not.toBe('json_object');
    }
  });

  it('reads no flag beyond the five structured-output flags', () => {
    const others = caps({
      supportsDeveloperRole: 'yes',
      supportsParallelToolCalls: 'yes',
      supportsToolChoiceNone: 'yes',
      cachedTokensSeen: 'yes',
      requiresToolResultName: 'yes',
      supportsUsageInStreaming: 'yes',
    });
    for (const [wire] of TABLES) expect(chooseRung(wire, others).rung).toBe('text');
  });

  it('places the recorded endpoints on their rungs', () => {
    // Anthropic's compatibility endpoint: json_schema strict accepted, json_object refused.
    const compat = caps({
      supportsJsonSchema: 'yes',
      supportsStrictMode: 'yes',
      supportsJsonObject: 'no',
      supportsTools: 'yes',
      supportsForcedToolChoice: 'yes',
    });
    expect(chooseRung('chat_completions', compat).rung).toBe('json_schema');
    // Claude Haiku 5.5 on the Messages wire: output_config.format answered.
    expect(chooseRung('anthropic_messages', compat).rung).toBe('json_schema');
  });
});
