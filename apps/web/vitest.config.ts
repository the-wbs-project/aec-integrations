import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The Angular build loads `.md` as text (`angular.json` `"loader": { ".md": "text" }`).
  // Mirror it so a Node spec can import a module that inlines Markdown, such as
  // `server/llms.ts` through `server-runtime.ts` (AECI-785).
  plugins: [
    {
      name: 'aeci-md-as-text',
      transform(code, id) {
        if (!id.endsWith('.md')) return null;
        return { code: `export default ${JSON.stringify(code)};`, map: null };
      },
    },
  ],
  test: {
    environment: 'node',
    // `e2e/**/*.unit.spec.ts` pin the Playwright config helpers (AECI-1955);
    // `playwright.config.ts` ignores them.
    include: ['src/**/*.spec.ts', 'e2e/**/*.unit.spec.ts'],
    // Angular component specs run through the Angular build pipeline, not
    // Vitest. We scope Vitest to non-Angular server-side modules
    // (e.g. `server-api-client.spec.ts`). `.integration.spec.ts` files run
    // via `vitest.integration.config.ts` (Miniflare).
    exclude: ['src/**/*.component.spec.ts', 'src/**/*.integration.spec.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      // Vitest only exercises server-side Worker modules (server-runtime,
      // server-api-client, etc.). Angular UI in src/app/** is covered by
      // the Angular build pipeline + E2E suite, not Vitest — including it
      // here would float false-low coverage numbers.
      include: ['src/*.ts'],
      exclude: ['src/main.ts', 'src/main.server.ts', 'src/server.ts', 'src/**/*.spec.ts'],
      thresholds: {
        lines: 70,
        branches: 60,
        functions: 70,
        statements: 70,
      },
    },
  },
});
