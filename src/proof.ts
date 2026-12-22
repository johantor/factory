import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { Sandbox } from './sandbox.ts';

/** Where crew saves what shows that the work does what was asked. Outside the checkout, so it is never committed. */
export const PROOF_DIR = '/tmp/proof';

export interface Proof {
  file: string;
  caption: string;
}

/** The file types that can go on a pull request, with how a browser should read them. */
const TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.json': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
};
const NAME = /^\w[\w.-]{0,99}$/;
const MAX_FILES = 20;
const MAX_BYTES = 5_000_000;

export function proofType(file: string): string | undefined {
  return NAME.test(file) ? TYPES[extname(file).toLowerCase()] : undefined;
}

export const isImage = (file: string) => proofType(file)?.startsWith('image/') ?? false;

/**
 * Copies what crew listed to `runDir`, and returns what arrived. `secrets` are values that must not
 * leave the run: a saved request can hold one. In a picture nobody can find them.
 */
export async function collectProof(
  sandbox: Sandbox, listed: Proof[], runDir: string, secrets: string[], log: (line: string) => void,
): Promise<Proof[]> {
  const proof: Proof[] = [];
  if (listed.length > MAX_FILES) log(`Crew listed ${listed.length} files of proof; only the first ${MAX_FILES} are kept`);
  mkdirSync(join(runDir, 'proof'), { recursive: true, mode: 0o700 });
  for (const { file, caption } of listed.slice(0, MAX_FILES)) {
    if (!proofType(file)) {
      log(`Left out of the proof: ${file} is not a picture or a text file`);
      continue;
    }
    const target = join(runDir, 'proof', file);
    const copied = await sandbox.agent(['head', '-c', String(MAX_BYTES + 1), '--', `${PROOF_DIR}/${file}`], { stdoutFile: target });
    const { size } = statSync(target);
    if (copied.code !== 0 || size === 0 || size > MAX_BYTES) {
      rmSync(target);
      log(`Left out of the proof: ${file} is ${size > MAX_BYTES ? 'larger than 5 MB' : 'missing or empty'}`);
      continue;
    }
    if (!isImage(file)) {
      const text = readFileSync(target, 'utf8');
      writeFileSync(target, secrets.filter(Boolean).reduce((clean, secret) => clean.replaceAll(secret, '***'), text));
    }
    proof.push({ file, caption: caption.replace(/\s+/g, ' ').trim().slice(0, 200) });
  }
  return proof;
}
