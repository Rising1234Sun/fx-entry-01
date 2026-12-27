// Sandbox entrypoint for predicted-forex-week-01 (Node 22+, stdlib only).
// Validates PREDICTED.json structure and copies it deterministically to /output/PREDICTED.json.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const MAX_BIND_BYTES = 16_384;
const BIND_NONCE_RE = /^mf1:[a-z2-7]{40}$/;

function run(): void {
  const srcPath = join(BOT_DIR, 'PREDICTED.json');
  const raw = readFileSync(srcPath);
  if (raw.byteLength === 0 || raw.byteLength > MAX_BIND_BYTES) {
    throw new Error(`Invalid PREDICTED.json byte length: ${raw.byteLength}`);
  }
  const parsed = JSON.parse(raw.toString('utf8')) as {
    handle?: string;
    order?: { client_order_id?: string };
    receipt?: { signature?: string; agent_id?: string };
  };
  if (
    !parsed?.handle ||
    !parsed?.order?.client_order_id ||
    !BIND_NONCE_RE.test(parsed.order.client_order_id) ||
    !parsed?.receipt?.signature
  ) {
    throw new Error('PREDICTED.json missing required valid handle, mf1 nonce, or receipt signature');
  }
  mkdirSync(OUTPUT_DIR, { recursive: true });
  writeFileSync(join(OUTPUT_DIR, 'PREDICTED.json'), raw);
}

try {
  run();
} catch (err) {
  console.error(`Entrypoint error: ${(err as Error).message}`);
  process.exit(1);
}
