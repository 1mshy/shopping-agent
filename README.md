# Agentic Dasher

A self-hosted shopping agent. It searches the shops and marketplaces it can reach for a good deal on a product, keeps watching prices, and learns what you like so it can suggest what to look for. It always ends at a link to the merchant: no carts, no checkout, no logins on your behalf.

> **Status: Phase 2 in progress (search and the model harness), early and unproven.** The server searches for a product and ranks what it reads, watches a product link or a product name, reads prices on a schedule and records alerts; a web UI shows them. A model is optional: without one a search is ranked by rules alone. Review findings are still open. See [`docs/plan.md`](docs/plan.md) for the roadmap and [`docs/progress.md`](docs/progress.md) for what has shipped and what is known to be wrong.

## Run it

```sh
docker compose up -d --build
```

Then open <http://localhost:8080>. Data lives in the `data` Docker volume. Compose names that volume after this folder, so from a renamed or a second folder the app starts empty; the old volume is still there under the old name. [docs/restore.md](docs/restore.md) says what the app backs up and how to restore it. Set `PORT` to publish on another port.

The API answers when it is opened by an IP address, `localhost`, a single-label name (`nas`) or a local-only name (`.local`, `.lan`, `.home`, `.internal`, `.home.arpa`, `.localdomain`, `.test`). To reach it by any other name (your own domain behind a reverse proxy, a tailnet name), list that name in the `ALLOWED_HOSTS` environment variable, comma-separated (`ALLOWED_HOSTS=dasher.example.org docker compose up -d`, or in a `.env` file beside the compose file); a leading dot lists a whole domain (`.fritz.box`). This is what stops a web page from pointing its own name at your server (DNS rebinding). Behind a proxy that serves HTTPS the name alone is not enough: `AUTH_TRUST_PROXY` is needed too (next paragraph).

From the sixth wrong password from one address on, sign-in from that address has to wait, one second at first and 15 minutes at most; a browser that is already signed in is not affected. Behind a reverse proxy, and with Docker Desktop, all devices can look like one address to the app, so one person's wrong passwords make everybody wait. If your proxy serves HTTPS, set `AUTH_TRUST_PROXY=true` in `.env` as well, or the first set-up and every sign-in are refused. The proxy must also send `X-Forwarded-Proto` and `X-Forwarded-For`, and pass on the `Host` the browser asked for (or send it as `X-Forwarded-Host`). Then make sure that the app's own port can be reached only through the proxy, because whoever reaches it directly can claim a new address for every guess.

Docker exposes the container’s interfaces to the fetch guard. Set `FETCH_DENY_CIDRS` to your router’s current WAN address and any local public prefixes, including your delegated IPv6 prefix. Use a comma-separated list of IP addresses or CIDRs in the environment or Compose `.env`. For example, `FETCH_DENY_CIDRS=192.0.2.40,2001:db8:1234::/48` uses documentation addresses. Replace them with your own values. Invalid entries stop startup. Recreate the container when the addresses change. These refusals apply alongside the built-in ranges and interface checks on each request and redirect.

Compose hands the core these settings from your environment or `.env`: `ALLOWED_HOSTS`, `FETCH_DENY_CIDRS`, `SEARXNG_URL`, `MARKET_COUNTRY`, `MARKET_CURRENCY`, `MARKET_LANGUAGE`, `FETCH_ROBOTS`, `AUTH_COOKIE_SECURE`, `AUTH_TRUST_PROXY`, `LLM_PREFILL` and `SETUP_LLM_STEP_DONE`. From `MARKET_COUNTRY` on they are defaults: a value saved in the app wins. Recreate the container (`docker compose up -d`) after a change. `SECRET_KEY` is not handed over; [docs/restore.md](docs/restore.md) says why and how to set it.

An upgrade is a `git pull` and the first command again. The app copies its database before it changes it ([docs/restore.md](docs/restore.md)).

## Web search

Open-web discovery is optional; the core works without it. The bundled add-on is a private [SearXNG](https://docs.searxng.org/) instance with DuckDuckGo, Yahoo and Bing (Google off), behind a Compose profile. It takes two settings, one that starts the add-on and one that tells the core to ask it. Put both in a file named `.env` beside the root `compose.yaml` (add them to the file if you have one):

```sh
COMPOSE_PROFILES=searxng
SEARXNG_URL=http://searxng:8080
```

Then start the app as before; from then on the same command keeps the add-on:

```sh
docker compose up -d --build
```

With only the first line the add-on runs and is never asked. It publishes no port: the core reaches it at `http://searxng:8080` on a Compose network of its own, `searxng`, which only the add-on and the core join. On that network the add-on can also reach the core's HTTP port (8080); the core's API is behind its login (every route except `/api/health` needs a session), as it is from anywhere else. The container runs as the image's own `searxng` user (uid 977) rather than root, with no new privileges, every Linux capability dropped, a read-only root file system (with in-memory file systems where the image writes: its config and cache directories, and `/tmp` capped at 64 MB), 512 MB of memory and 256 processes at most. Its settings are [`addons/searxng/settings.yml`](addons/searxng/settings.yml) (JSON only, limiter and anything that calls out off); restart the service after editing them. Set `SEARXNG_SECRET` to keep a fixed secret key; otherwise a random one is generated at each start, and the service refuses to start if it cannot make one. Instead of the add-on you can point `SEARXNG_URL` at your own SearXNG instance (its `search.formats` must include `json`; its URL may have a path, but not `//`, a backslash, a query or login details). There is no setting for a Tavily or Exa key yet. Each engine gets at most 20 queries an hour, an engine that refuses (too many requests, a CAPTCHA) rests for 10 minutes, and a query asked again within 24 hours is answered from a cache. Public engines throttle at real use, so a search may report engines that did not answer. Watch sweeps never search the web; a watch looks for new stores at most once a day (one lookup of up to four searches; a lookup where every search failed lets another try, but a watch makes at most eight searches a day).

## Develop

Requirements: Node.js 26 (`engines >= 24.12`; see `.nvmrc`) and pnpm 12 (`corepack` is not bundled with Node 26, so install pnpm with `npm i -g pnpm@12`).

```sh
pnpm install
pnpm dev          # server on :8080 (node --watch, TypeScript run directly) + Vite on :5173
pnpm check        # lint + typecheck + tests, as CI runs them
pnpm build        # web (Vite) then server (tsdown) into dist/
pnpm start        # run the built server, serving the built SPA
pnpm image:build && pnpm image:budgets   # build the core image and check S§5.14 budgets
```

| Path | What |
|---|---|
| `apps/server` | Hono app: API, SSE, scheduler, jobs, notify, auth, settings |
| `apps/web` | Vite + React SPA |
| `packages/shared` | Zod schemas, API and event types, Money and Currency |
| `packages/core` | Pure domain code, no I/O, no LLM |
| `packages/db` | Drizzle schema, SQL migrations, SQLite access |
| `packages/fetch` | Guard, HTTP transport, wall classifier, pacing, playbook |
| `packages/sources` | Readers, platform routes, store directory |
| `packages/llm` | LLM wire adapters, capability probe, structured output, usage and cost (Phase 2, being built) |
| `packages/agent` | Harness: run loop, budgets, run records, prompts (Phase 2, being built) |
| `docker/` | Core `Dockerfile` and `compose.yaml` |
| `docs/` | [Spec](docs/spec.md), [plan](docs/plan.md), [progress log](docs/progress.md) |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

Source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE): free to use, modify and share for any non-commercial purpose (personal use, hobby projects, research, charities, schools and other non-commercial organisations). Commercial use is not permitted. Because of that restriction this is not an OSI "open source" licence.
