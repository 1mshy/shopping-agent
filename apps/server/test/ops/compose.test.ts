// docker/compose.yaml passes the core every setting a person can set in the environment. It passed
// two of them until P2-O2, and the web search add-on ran unasked. A setting added to the registry, to
// config.ts or to the key's loading belongs in the Compose file or, with its reason, in LEFT_OUT.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '../../src/config.ts';
import { loadOrCreateKey } from '../../src/secrets/index.ts';
import { SETTING_DEFINITIONS } from '../../src/settings/registry.ts';

/** What the server reads and Compose does not pass, and why. */
const LEFT_OUT: Readonly<Record<string, string>> = {
  PORT: 'the port on the host; in the container it is always 8080, where the port mapping leads',
  HOST: 'an address other than all of the container’s would cut the published port off, and some shells set HOST to the machine’s name',
  DATA_DIR:
    'the volume is mounted at /data; anywhere else the data would be lost with the container',
  WEB_ROOT: 'where the image keeps the web app',
  APP_VERSION: 'what the image was built from',
  SECRET_KEY:
    'a common name: another program’s key found in the shell would stop the start, and any new key makes the stored secrets unreadable; docs/restore.md says how to set it on purpose',
};

/** The names an environment is asked for. */
function namesRead(read: (env: Record<string, string | undefined>) => unknown): string[] {
  const names = new Set<string>();
  read(
    new Proxy<Record<string, string | undefined>>(
      {},
      {
        get(_, name) {
          names.add(String(name));
          return undefined;
        },
      },
    ),
  );
  return [...names];
}

function serverReads(): string[] {
  const dataDir = mkdtempSync(join(tmpdir(), 'dasher-compose-'));
  try {
    return [
      ...namesRead((env) => loadConfig(env)),
      ...namesRead((env) => loadOrCreateKey({ dataDir, env })),
      ...SETTING_DEFINITIONS.flatMap((d) => (d.env === null ? [] : [d.env])),
    ];
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

/** `services.core.environment` of the Compose file, comments left out. */
function coreEnvironment(): Map<string, string> {
  const file = new URL('../../../../docker/compose.yaml', import.meta.url);
  const lines = readFileSync(file, 'utf8').split('\n');
  const from = lines.indexOf('    environment:', lines.indexOf('  core:'));
  const found = new Map<string, string>();
  for (const line of lines.slice(from + 1)) {
    if (!line.startsWith('      ')) break;
    const entry = /^ {6}([A-Z_]+): (.*)$/.exec(line);
    if (entry) found.set(entry[1] as string, entry[2] as string);
    else expect(line).toMatch(/^ {6}#/);
  }
  return found;
}

it('passes every setting of the server, or its reason is given here', () => {
  const passed = [...coreEnvironment().keys()];
  expect([...passed, ...Object.keys(LEFT_OUT)].sort()).toEqual([...new Set(serverReads())].sort());
});

it('passes each as it is set on the host, and empty (which is not set) otherwise', () => {
  for (const [name, value] of coreEnvironment()) expect(value).toBe(`\${${name}:-}`);
});

it('an empty setting is no setting', () => {
  const names = [...coreEnvironment().keys()];
  const empty = loadConfig(Object.fromEntries(names.map((name) => [name, ''])));
  expect(empty).toEqual(loadConfig({}));
  expect(empty.searxngUrl).toBeNull();
});

it.each([
  'my-searx:8080',
  'http://someone:hunter2@searxng:8080',
  'http://searxng:8080/?key=hunter2',
  'somewhere else',
])('a SEARXNG_URL that cannot be used stops the start by its name alone (%s)', (value) => {
  let message = '';
  try {
    loadConfig({ SEARXNG_URL: value });
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain('SEARXNG_URL');
  expect(message).not.toContain(value);
  expect(message).not.toContain('hunter2');
});

it('takes the add-on and an instance of one’s own', () => {
  for (const url of ['http://searxng:8080', 'https://search.example.org/searx']) {
    expect(loadConfig({ SEARXNG_URL: ` ${url} ` }).searxngUrl).toBe(url);
  }
});
