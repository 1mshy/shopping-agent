// Loaded into the server's process before its entry point (`node --import`, shutdown.test.ts). It
// changes nothing the server does: it writes down, in SHUTDOWN_NOTES, the order of what happens once
// the HTTP server is asked to close, and whether the database was still open then. Its 3 s are a timer
// of the server's own event loop, begun in the same turn as the server's timer: timers end in the
// order of their times, however slow the machine is, so the order says which was the shorter.
// On Windows, which has no signals, it also raises the SIGTERM the test asks for on stdin.
import { appendFileSync, existsSync } from 'node:fs';
import { Server } from 'node:http';
import { join } from 'node:path';

const { DATA_DIR = '', SHUTDOWN_NOTES = '' } = process.env;
const note = (what: string) => appendFileSync(SHUTDOWN_NOTES, `${what}\n`);
/** SQLite keeps this file for as long as the database is open. */
const database = () =>
  existsSync(join(DATA_DIR, 'agentic-dasher.db-wal')) ? 'database open' : 'database closed';

if (process.platform === 'win32') process.stdin.once('data', () => process.emit('SIGTERM'));

const { close, closeAllConnections } = Server.prototype;
Server.prototype.close = function (this: Server, ...args) {
  this.prependOnceListener('close', () => note(`server stopped, ${database()}`));
  setTimeout(() => note('3 s passed'), 3_000).unref();
  return close.apply(this, args);
};
Server.prototype.closeAllConnections = function (this: Server) {
  note(`connections closed, ${database()}`);
  closeAllConnections.call(this);
};
