import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';

export interface ExecOptions {
  input?: string;
  env?: Record<string, string>;
  /** Write stdout to this file instead of returning it. */
  stdoutFile?: string;
  signal?: AbortSignal;
  /** In a process group of its own, so that Ctrl-C in the terminal does not reach it. */
  detached?: boolean;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program without a shell and returns its result, whatever the exit code. */
export async function tryExec(command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  options.signal?.throwIfAborted();
  const child = spawn(command, args, {
    env: { ...process.env, ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    signal: options.signal,
    detached: options.detached,
  });
  const exited = new Promise<number>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? -1));
  });
  // A child that exits before it reads its input is reported by its exit code.
  child.stdin.on('error', () => {});
  child.stdin.end(options.input ?? '');

  let stdout = '';
  let stderr = '';
  let written: Promise<void> | undefined;
  if (options.stdoutFile) {
    const file = createWriteStream(options.stdoutFile, { mode: 0o600 });
    written = finished(child.stdout.pipe(file));
  } else {
    child.stdout.setEncoding('utf8').on('data', (text: string) => (stdout += text));
  }
  child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text));

  const [code] = await Promise.all([exited, written]);
  return { code, stdout, stderr };
}

/** Runs a program and throws with its error output when it fails. */
export async function exec(command: string, args: string[], options: ExecOptions = {}): Promise<string> {
  const result = await tryExec(command, args, options);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().slice(-4000);
    throw new Error(`${command} ${args[0] ?? ''} failed with exit code ${result.code}\n${detail}`);
  }
  return result.stdout;
}
