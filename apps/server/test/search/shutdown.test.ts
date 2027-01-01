// P2-6b, fix round 1: shutdown does not wait on a connection that never finishes. A socket still
// open 2 s after the HTTP server was asked to close is closed, so the database is closed and the
// process exits 0 well before the 10 s forced exit (a stalled stream, or any client, cannot hold
// it). The real entry point, on a temporary data directory, loopback only.
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, connect as tcp } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SERVER_DIR = resolve(import.meta.dirname, '../..');

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const s = createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const address = s.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      s.close(() => done(port));
    });
  });
}

/** A connection that wrote `text` and no more: what it was answered, and when it was closed. */
function unfinished(port: number, text: string) {
  const socket = tcp(port, '127.0.0.1');
  const seen = { answer: '', closedAt: 0 };
  socket.on('error', () => {});
  const closed = new Promise<void>((done) => {
    socket.once('close', () => {
      seen.closedAt = Date.now();
      done();
    });
  });
  /** An answer's headers came, or the connection was closed. */
  const answered = new Promise<void>((done) => {
    socket.on('data', (b: Buffer) => {
      seen.answer += b.toString();
      if (seen.answer.includes('\r\n\r\n')) done();
    });
    void closed.then(done);
  });
  const written = new Promise<void>((done) => socket.write(text, () => done()));
  return { seen, closed, answered, written };
}

describe('shutdown with a connection that never finishes', () => {
  let child: ChildProcess | null = null;
  let dir: string | null = null;
  afterEach(() => {
    child?.kill('SIGKILL');
    child = null;
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('closes it 2 s after the server stops listening, closes the database and exits 0', async ({
    onTestFailed,
  }) => {
    dir = mkdtempSync(join(tmpdir(), 'dasher-shutdown-'));
    const port = await freePort();
    const notes = join(dir, 'notes.txt');
    const probe = pathToFileURL(join(import.meta.dirname, 'shutdown-probe.ts')).href;
    const proc = spawn(process.execPath, ['--import', probe, 'src/index.ts'], {
      cwd: SERVER_DIR,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: dir,
        DATA_DIR: join(dir, 'data'),
        SHUTDOWN_NOTES: notes,
        PORT: String(port),
        HOST: '127.0.0.1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child = proc;
    let output = '';
    let waitingFor = 'the start';
    // Also where the test's own time limit ends it, which else says nothing of the server.
    onTestFailed(() =>
      console.error(`last waited for ${waitingFor}; the server wrote:\n${output}`),
    );
    proc.stdout?.on('data', (b: Buffer) => {
      output += b.toString();
    });
    proc.stderr?.on('data', (b: Buffer) => {
      output += b.toString();
    });
    const exited = new Promise<number | null>((done) => proc.once('exit', (code) => done(code)));
    for (let i = 0; i < 300 && !output.includes('listening on'); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(output).toContain('listening on');
    // The server must have read of each connection before the signal: one it has accepted but not yet
    // read from can count as idle, and is closed at once. So the signal waits for signs, not a time.
    // Headers that never end are never answered. But the server takes connections in their order and
    // reads all that have something to read in one turn, so once it has answered two requests made
    // after these bytes were written, one after the other, it has read them.
    waitingFor = 'answers beside unfinished headers';
    const headers = unfinished(port, `GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Un`);
    await headers.written;
    for (let i = 0; i < 2; i++) {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      expect(response.status, await response.text()).toBe(200);
    }
    // A request whose body never comes: Node answers `100 Continue` once it has read the headers.
    waitingFor = '100 Continue';
    const body = unfinished(
      port,
      [
        'POST /api/auth/login HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        `Origin: http://127.0.0.1:${port}`,
        'Content-Type: application/json',
        'Content-Length: 2',
        'Expect: 100-continue',
        '\r\n',
      ].join('\r\n'),
    );
    await body.answered;
    // SQLite takes this file away when the database is closed, and not when the process just ends.
    const wal = join(dir, 'data', 'agentic-dasher.db-wal');
    expect(existsSync(wal)).toBe(true);
    waitingFor = 'the exit';
    const asked = Date.now();
    // Windows has no signal to send: `kill` ends the process at once. There the probe raises it.
    if (process.platform === 'win32') proc.stdin.write('now\n');
    else proc.kill('SIGTERM');
    const code = await exited;
    const took = Date.now() - asked;
    await Promise.all([headers.closed, body.closed]);
    expect(code, output).toBe(0);
    // Nothing but the sign was ever answered: both requests were unfinished until the end.
    expect(headers.seen.answer).toBe('');
    expect(body.seen.answer).toBe('HTTP/1.1 100 Continue\r\n\r\n');
    // Each was held by itself: the other alone would keep the process as long.
    expect(headers.seen.closedAt - asked).toBeGreaterThanOrEqual(1_900);
    expect(body.seen.closedAt - asked).toBeGreaterThanOrEqual(1_900);
    expect(took).toBeGreaterThanOrEqual(1_900);
    expect(took).toBeLessThan(8_000);
    expect(existsSync(wal), 'the database was not closed').toBe(false);
    // The order in the server itself (shutdown-probe.ts), which no slow machine changes: the
    // connections were closed before 3 s had passed, and the database only once the server had stopped.
    const order = readFileSync(notes, 'utf8').trim().split('\n');
    expect(order[0]).toBe('connections closed, database open');
    expect(order).toContain('server stopped, database open');
  }, 30_000);
});
