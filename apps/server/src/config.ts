import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type OwnNetwork, parseDeniedNetworks } from '@agentic-dasher/fetch';
import { parseAllowedHosts } from './auth/host.ts';

// Same relative path from src/config.ts and from the bundled dist/index.mjs.
const DEFAULT_WEB_ROOT = fileURLToPath(new URL('../../web/dist', import.meta.url));

export interface Config {
  port: number;
  host: string | undefined;
  /** Host names the API answers for besides addresses and local names (auth/host.ts). */
  allowedHosts: string[];
  deniedNetworks: readonly OwnNetwork[];
  /** ALLOWED_HOSTS entries that are not host names, as written. */
  rejectedAllowedHosts: string[];
  dataDir: string;
  /** The operator's SearXNG (the add-on is http://searxng:8080); null: the search has no web search. */
  searxngUrl: string | null;
  webRoot: string;
  version: string;
}

/** Environment defaults only. Settings proper live in the database (S§5.13), from Phase 1. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer between 1 and 65535, got ${env.PORT}`);
  }
  const allowed = parseAllowedHosts(env.ALLOWED_HOSTS);
  return {
    port,
    host: env.HOST || undefined,
    allowedHosts: allowed.names,
    deniedNetworks: parseDeniedNetworks(env.FETCH_DENY_CIDRS),
    rejectedAllowedHosts: allowed.rejected,
    dataDir: resolve(env.DATA_DIR ?? 'data'),
    searxngUrl: env.SEARXNG_URL?.trim() || null,
    webRoot: env.WEB_ROOT ? resolve(env.WEB_ROOT) : DEFAULT_WEB_ROOT,
    version: env.APP_VERSION ?? '0.0.0-dev',
  };
}
