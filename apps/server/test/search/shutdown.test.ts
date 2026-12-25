// P2-6b, fix round 1: shutdown does not wait on a connection that never finishes. A socket still
// open 2 s after the HTTP server was asked to close is closed, so the database is closed and the
// process exits 0 well before the 10 s forced exit (a stalled stream, or any client, cannot hold
// it). The real entry point, on a temporary data directory, loopback only.
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, connect as tcp } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

describe('shutdown with a connection that never finishes', () => {
  let child: ChildProcess | null = null;
  let dir: string | null = null;
  afterEach(() => {
    child?.kill('SIGKILL');
    child = null;
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('closes it 2 s after the server stops listening, closes the database and exits 0', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dasher-shutdown-'));
    const port = await freePort();
    const proc = spawn(process.execPath, ['src/index.ts'], {
      cwd: SERVER_DIR,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: dir,
        DATA_DIR: join(dir, 'data'),
        PORT: String(port),
        HOST: '127.0.0.1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child = proc;
    let output = '';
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
    // A request whose body never comes. Node answers `100 Continue` once it has read the headers, and
    // only then is the connection sure to count as busy: one the server has accepted but not yet read
    // from can count as idle, and is closed at once. So the signal waits for that answer, not a time.
    const socket = tcp(port, '127.0.0.1');
    let answer = '';
    const held = new Promise<void>((done) => {
      socket.on('data', (b: Buffer) => {
        answer += b.toString();
        if (answer.includes('\r\n\r\n')) done();
      });
      socket.once('close', () => done());
    });
    socket.on('error', () => {});
    socket.write(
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
    await held;
    const asked = Date.now();
    proc.kill('SIGTERM');
    const code = await exited;
    const took = Date.now() - asked;
    socket.destroy();
    expect(code, output).toBe(0);
    // Nothing but the sign was ever answered: the request was unfinished until the end.
    expect(answer).toBe('HTTP/1.1 100 Continue\r\n\r\n');
    expect(took).toBeGreaterThanOrEqual(1_900);
    expect(took).toBeLessThan(8_000);
  }, 30_000);
});
