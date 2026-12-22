import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';

export interface Step {
  id: string;
  status: string;
  worker?: string;
}

export interface Progress {
  steps: Step[];
  /** What the factory did, such as building the image. */
  log: string[];
  /** Crew's latest messages and tool calls, oldest first. */
  activity: string[];
}

const TAIL_BYTES = 256 * 1024;

/** Reads a run's folder. Everything in it can be missing or half-written while the run goes on. */
export function readProgress(runDir: string): Progress {
  const plans = existsSync(runDir) ? readdirSync(runDir).filter((name) => /^plan-.*\.md$/.test(name)) : [];
  return {
    steps: plans.flatMap((name) => parseSteps(readFileSync(join(runDir, name), 'utf8'))),
    log: tail(join(runDir, 'run.log')).split('\n').filter(Boolean),
    activity: parseActivity(tail(join(runDir, 'events.jsonl'))).slice(-12),
  };
}

/** Reads the `id:`, `status:` and `worker:` lines of crew's plan, whatever Markdown is around them. */
export function parseSteps(plan: string): Step[] {
  const steps: Step[] = [];
  for (const line of plan.split('\n')) {
    const match = /^[\s\-*#>`]*(id|status|worker)[*`]*:[\s*`]*([^`*]*)/.exec(line);
    if (!match) continue;
    const [, key, raw = ''] = match;
    const value = raw.trim();
    if (key === 'id') steps.push({ id: value, status: 'pending' });
    const step = steps.at(-1);
    if (step && key === 'status') step.status = value.split(/\s/)[0] ?? '';
    if (step && key === 'worker') step.worker = value;
  }
  return steps;
}

export function parseActivity(events: string): string[] {
  return events.split('\n').flatMap((line) => {
    try {
      const event = JSON.parse(line);
      if (event?.type !== 'assistant' || !Array.isArray(event.message?.content)) return [];
      return event.message.content.flatMap(describe);
    } catch {
      return []; // The tail starts inside a line, and the last line can be half-written.
    }
  });
}

function describe(block: { type?: string; text?: string; name?: string; input?: Record<string, unknown> }): string[] {
  if (block.type === 'text' && block.text?.trim()) return [block.text.trim().slice(0, 400)];
  if (block.type !== 'tool_use') return [];
  const detail = block.input?.description ?? block.input?.file_path ?? block.input?.command ?? '';
  return [`${block.name}${detail ? `: ${String(detail).slice(0, 160)}` : ''}`];
}

function tail(file: string): string {
  if (!existsSync(file)) return '';
  const handle = openSync(file, 'r');
  try {
    const { size } = fstatSync(handle);
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
    readSync(handle, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString('utf8');
  } finally {
    closeSync(handle);
  }
}
