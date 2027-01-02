// Run as a process of its own (cancel-crash.test.ts): a search is cancelled while a shop's page is
// being read, and the process is ended in the same turn, as by a kill -9, before the search can end.
// It writes the database's place, the search's id and the cancel's time on stdout first.
import { writeSync } from 'node:fs';
import { hits, SEC, World } from './harness.ts';

const PAGE = 'https://slow.example.ca/products/widget-pro';
const w = new World();
w.webAnswers.set('Widget Pro', { outcome: { hits: hits('searxng:duckduckgo', PAGE) } });
w.reads.set(PAGE, [{ hang: true, read: {} }]);
const svc = w.build();
const started = svc.start({ input: 'Widget Pro', origin: 'user' });
if (!started.ok) throw new Error('not started');
await w.advance(2 * SEC);
const answer = svc.cancel(started.searchRunId, { askedByPerson: true });
const { dir, file } = w.tmp;
writeSync(1, JSON.stringify({ dir, file, id: started.searchRunId, at: w.clock.iso, answer }));
process.kill(process.pid, 'SIGKILL');
