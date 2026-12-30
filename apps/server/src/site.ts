// What the server serves: the API and, where it is built, the web app, both under the response headers
// below (S§5.15).
import { relative } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { type Env, Hono, type MiddlewareHandler } from 'hono';
import { findWebPage } from './web-page.ts';

/**
 * Sent with every answer. The page runs and shows only what this server serves: no script, style,
 * image or connection of another origin and none written into the page, and it stands in no other
 * page's frame. A view that is to show a shop's images needs `img-src` widened here.
 *
 * `Referrer-Policy` is `same-origin` and not `no-referrer`: neither tells a shop where a link was
 * pressed, but under the second a browser can send `Origin: null` with the app's own requests, which
 * the CSRF rule refuses (auth/guard.ts). Nothing here needs https, since many installs are reached
 * over plain http in a home network: no HSTS, no `upgrade-insecure-requests`.
 */
export const RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': [
    "default-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
  // `frame-ancestors` for a browser that does not know it.
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
};

/** Sets them once the answer is there, an error's too; a stream's body is not touched. */
const responseHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  for (const [name, value] of Object.entries(RESPONSE_HEADERS)) c.res.headers.set(name, value);
};

/**
 * The page is asked for again each time it is opened: it names the files of its build, and an old copy
 * from the browser's cache would name files that an update has taken away (P2-W4). Those files have
 * their content's hash in their names and are left to the browser.
 */
const pageNotKept: MiddlewareHandler = async (c, next) => {
  await next();
  if (c.res.headers.get('content-type')?.startsWith('text/html')) {
    c.res.headers.set('Cache-Control', 'no-cache');
  }
};

/**
 * The API, with the web app of `webRoot` beside it (the production image). In development Vite serves
 * the web app and proxies /api here, so there is no `index.html` and only the API is served.
 */
export function createSite<E extends Env>(
  api: Hono<E, never, string>,
  webRoot: string,
  page = findWebPage(webRoot),
): Hono {
  const site = new Hono().use('*', responseHeaders).route('/', api);
  if (page !== null) {
    site.use('/*', pageNotKept, serveStatic({ root: relative(process.cwd(), webRoot) }));
    site.get('*', (c) => (c.req.path.startsWith('/api/') ? c.notFound() : c.html(page.html())));
  }
  return site;
}
