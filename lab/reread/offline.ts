// Re-runs the reader ladder on pages lab/reread/run.ts saved, with no network: each listing's saved
// responses are served again in the order they were asked. For checking a reader change against
// the real answers. Usage: node lab/reread/offline.ts <out-dir of run.ts> <listing number>...
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PageResult } from '../../packages/fetch/src/index.ts';
import {
  PLATFORM_READERS,
  type ReaderContext,
  type ReadRequest,
  readListing,
} from '../../packages/sources/src/index.ts';

const out = process.argv[2] as string;
for (const n of process.argv.slice(3)) {
  const dir = readdirSync(out).find((d) => d.startsWith(`${n.padStart(2, '0')}-`));
  if (dir === undefined) continue;
  const base = join(out, dir);
  const saved = JSON.parse(readFileSync(join(base, 'outcome.json'), 'utf8')) as {
    request: ReadRequest;
  };
  const answers = readdirSync(base)
    .filter((f) => /^\d\d-(api|http)-.*\.meta\.json$/.test(f))
    .sort()
    .map((f): PageResult => {
      const meta = JSON.parse(readFileSync(join(base, f), 'utf8'));
      const bodyFile = join(base, f.replace(/\.meta\.json$/, '.body'));
      let body: Uint8Array = new Uint8Array();
      try {
        body = readFileSync(bodyFile);
      } catch {}
      return {
        outcome: meta.outcome,
        response:
          meta.status === null
            ? null
            : {
                status: meta.status,
                finalUrl: meta.finalUrl,
                headers: meta.headers,
                setCookies: meta.setCookies,
                contentType: meta.contentType,
                body,
                text: new TextDecoder().decode(body),
              },
      };
    });
  let i = 0;
  const context: ReaderContext = {
    get: async () =>
      answers[i++] ?? {
        outcome: { kind: 'network_error', rung: 'http', code: 'OFFLINE_NO_ANSWER' },
        response: null,
      },
    now: Date.now,
  };
  const result = await readListing(saved.request, PLATFORM_READERS, context);
  const summary =
    result.kind === 'read'
      ? `read ${result.read.method} ${result.read.currency} ${result.read.sticker} ${result.read.availability}`
      : `failed ${result.reason}: ${result.detail}`;
  console.info(`${n} ${dir}: ${summary}`);
}
