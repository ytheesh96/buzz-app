import { test as base, expect } from "./playwright-test.mjs";
import react from "@vitejs/plugin-react";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createServer, warmUp } from "./vite-server.mjs";
import { seedThreadPlacement } from "./thread-placement.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

// Shared pre-warmed source server per worker. Playwright still owns a fresh
// context per test; tests that need same-origin HTTP responses Playwright's
// page.route cannot intercept (such as <a download>) register a per-test
// handler through sourceMiddleware, which clears after the test finishes.
export const test = base.extend({
  _source: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructured fixture argument.
    async ({}, use) => {
      let middleware;
      const server = await createServer({
        root,
        configFile: false,
        envFile: false,
        plugins: [
          react(),
          {
            name: "source-fixture-middleware",
            configureServer(server) {
              server.middlewares.use((req, res, next) =>
                middleware ? middleware(req, res, next) : next(),
              );
            },
          },
        ],
        logLevel: "error",
        server: { host: "127.0.0.1", port: 0, strictPort: true },
      });
      try {
        await server.listen();
        // A worker's first fixture page otherwise transforms about 1,700
        // modules inside its navigation timeout, and the failed test's
        // replacement worker starts cold again. The pages share most of that
        // graph, so transform every one of them once, in this fixture's budget.
        const pages = await readdir(new URL("../fixtures/", import.meta.url));
        await warmUp(
          server,
          pages
            .filter((page) => page.endsWith(".html"))
            .map((page) => `/tests/fixtures/${page}`),
        );
        await use({
          origin: `http://127.0.0.1:${server.httpServer.address().port}`,
          setMiddleware(next) {
            middleware = next;
          },
        });
      } finally {
        middleware = undefined;
        await server.close();
      }
    },
    { scope: "worker", timeout: 60_000 },
  ],
  sourceOrigin: [
    async ({ _source }, use) => {
      await use(_source.origin);
    },
    { scope: "worker" },
  ],
  sourceMiddleware: async ({ _source }, use) => {
    try {
      await use((handler) => {
        _source.setMiddleware(handler);
      });
    } finally {
      _source.setMiddleware(undefined);
    }
  },
  baseURL: async ({ sourceOrigin }, use) => use(sourceOrigin),
  // Open threads and panels in: "side", "main" or "inline" (the app default).
  // Pages open tabs unless they opt into inline.
  threadPlacement: ["side", { option: true }],
  context: async ({ context, threadPlacement }, use) => {
    if (threadPlacement !== "inline")
      await seedThreadPlacement(context, threadPlacement);
    await use(context);
  },
});
export { expect };
