import { createHash } from 'node:crypto';
import { WEB_BUILD_META } from '@agentic-dasher/shared';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/**
 * Names the build in `index.html` (P2-W4): a hash of the page and of the names of its files, which hold
 * the hashes of what is in them. The same sources give the same name.
 */
function webBuildName(): Plugin {
  return {
    name: 'web-build-name',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, { bundle }) {
        const files = Object.keys(bundle ?? {}).sort();
        const hash = createHash('sha256').update(JSON.stringify([html, files]));
        const content = hash.digest('hex').slice(0, 16);
        return [{ tag: 'meta', attrs: { name: WEB_BUILD_META, content }, injectTo: 'head' }];
      },
    },
  };
}

export default defineConfig({
  plugins: [react(), webBuildName()],
  server: {
    proxy: {
      '/api': process.env.API_URL ?? 'http://localhost:8080',
    },
  },
  build: {
    target: 'es2022',
    rolldownOptions: {
      output: {
        // A file of its own, with the part of the schema library that it sets, that runs before every file that makes a schema.
        // Left to the bundler it can stand in the entry's file, which runs after those it imports.
        codeSplitting: {
          groups: [{ name: 'no-eval', test: /[\\/]shared[\\/]src[\\/]no-eval\.ts$/ }],
        },
      },
    },
  },
});
