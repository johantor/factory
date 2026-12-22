import { readFileSync } from 'node:fs';
import type { Proof } from './proof.ts';

/** What crew reports at the end of a run. Claude Code checks its answer against this schema. */
export const RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['outcome', 'branch', 'reason', 'blocking', 'skippedChecks', 'proof'],
  properties: {
    outcome: { enum: ['go', 'no-go', 'blocked'] },
    branch: { type: ['string', 'null'] },
    reason: { type: 'string' },
    blocking: { type: 'array', items: { type: 'string' } },
    skippedChecks: { type: 'array', items: { type: 'string' } },
    proof: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['file', 'caption'],
        properties: { file: { type: 'string' }, caption: { type: 'string' } },
      },
    },
  },
};

export interface CrewResult {
  outcome: 'go' | 'no-go' | 'blocked';
  branch: string | null;
  reason: string;
  blocking: string[];
  skippedChecks: string[];
  proof: Proof[];
}

export interface Session {
  crew?: CrewResult;
  /** Why there is no usable result. */
  error?: string;
  usd?: number;
}

/** Reads the last result event of a `stream-json` log. Anything unexpected is an error, never a `go`. */
export function readSession(eventsFile: string): Session {
  let last: Record<string, unknown> | undefined;
  for (const line of readFileSync(eventsFile, 'utf8').split('\n')) {
    try {
      const event = JSON.parse(line);
      if (event?.type === 'result') last = event;
    } catch {
      // A killed session can leave half a line.
    }
  }
  if (!last) return { error: 'Claude ended without a result' };
  const usd = typeof last.total_cost_usd === 'number' ? last.total_cost_usd : undefined;
  if (last.is_error || last.subtype !== 'success') {
    return { usd, error: `Claude ended with ${last.subtype}: ${String(last.result ?? 'no message').slice(0, 500)}` };
  }
  if (!isCrewResult(last.structured_output)) return { usd, error: 'Claude returned a malformed result' };
  return { usd, crew: last.structured_output };
}

function isCrewResult(value: unknown): value is CrewResult {
  const result = value as CrewResult | null | undefined;
  const isTexts = (list: unknown) => Array.isArray(list) && list.every((item) => typeof item === 'string');
  return (
    ['go', 'no-go', 'blocked'].includes(result?.outcome as string) &&
    (result?.branch === null || typeof result?.branch === 'string') &&
    typeof result.reason === 'string' &&
    isTexts(result.blocking) &&
    isTexts(result.skippedChecks) &&
    Array.isArray(result.proof) &&
    result.proof.every((proof) => typeof proof?.file === 'string' && typeof proof.caption === 'string')
  );
}
