// Started by tidy.test.ts: opens a lab whose probe never ends, as a run does, and waits to be stopped.
import { rmSync, writeFileSync } from 'node:fs';
import { openLab } from '../lib/step.ts';
import { atEnd, tidyOnSignals } from '../lib/tidy.ts';

const [lock, how] = process.argv.slice(2) as [string, string];
tidyOnSignals();
writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
atEnd(() => rmSync(lock, { force: true }));
const alive = setInterval(() => {}, 1_000);
if (process.platform === 'win32' && how !== 'throw') {
  process.stdin.once('data', () => process.emit(how as 'SIGINT' | 'SIGTERM'));
}
await openLab({
  endpointFor: () => null,
  model: 'none',
  clean: (text) => text,
  prepare: async (_, dir) => {
    console.info(dir);
    if (how === 'throw')
      setTimeout(() => {
        throw new Error('a crash');
      }, 10);
    return new Promise(() => {});
  },
});
clearInterval(alive);
