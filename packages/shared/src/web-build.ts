// Which build of the web page the server serves (S§5.14 "Upgrades", P2-W4). `vite build` writes it into
// `index.html`; the page reads its own there, and the server names the one it serves in a header of its
// answers, so that a page left open over an update learns of it.

/** The name of the `<meta>` in `index.html`. */
export const WEB_BUILD_META = 'web-build';
/** The header of the answers under `/api`. */
export const WEB_BUILD_HEADER = 'X-Web-Build';
/** 16 hex digits. */
export const WEB_BUILD = /^[0-9a-f]{16}$/;
