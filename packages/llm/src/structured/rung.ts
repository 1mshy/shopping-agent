// The rung of the structured-output ladder (S§5.7), chosen by capability flag alone: no rung is
// tried, failed and stepped down from at run time. A flag of `unknown` counts as no (the probe
// fills the flags when an endpoint is saved).
import type { CapabilityFlag, EndpointCapabilities, LlmWire } from '@agentic-dasher/shared';
import type { StructuredOutputRung } from '../seam/seam.ts';

/**
 * How the ladder asks one endpoint for JSON. `strict`: the schema is sent in a strict mode's form
 * (every object closed, every property required; `schema.ts`). `forced`: the tool rung forces its
 * tool; otherwise it offers it with `auto` and checks that the call was made.
 */
export interface LadderRung {
  readonly rung: StructuredOutputRung;
  readonly strict: boolean;
  readonly forced: boolean;
}

const yes = (flag: CapabilityFlag) => flag === 'yes';
const rung = (r: StructuredOutputRung, strict = false, forced = false): LadderRung => ({
  rung: r,
  strict,
  forced,
});

/**
 * - Chat Completions (and Responses, whose flags mean the same): strict json_schema (json_schema and
 *   strict mode both yes) → json_object → a forced tool (tools and a forced choice yes; strict where
 *   strict mode is yes) → text.
 * - Anthropic Messages: `output_config.format` (json_schema yes) → a tool, strict where strict mode
 *   is yes, forced where a forced choice is yes, otherwise `auto` → text. No json_object rung.
 */
export function chooseRung(wire: LlmWire, c: EndpointCapabilities): LadderRung {
  const strict = yes(c.supportsStrictMode);
  const forced = yes(c.supportsForcedToolChoice);
  if (wire === 'anthropic_messages') {
    if (yes(c.supportsJsonSchema)) return rung('json_schema', true);
    if (yes(c.supportsTools)) return rung('tool', strict, forced);
    return rung('text');
  }
  if (yes(c.supportsJsonSchema) && strict) return rung('json_schema', true);
  if (yes(c.supportsJsonObject)) return rung('json_object');
  if (yes(c.supportsTools) && forced) return rung('tool', strict, true);
  return rung('text');
}
