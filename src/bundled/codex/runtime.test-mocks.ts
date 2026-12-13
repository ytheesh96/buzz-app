// State the Codex runtime test files' module mocks share with their tests.
// Each test file's `vi.mock` factories import it, so a factory and the tests
// in its file see the same objects.

/** What the gateway's own route module reports, where a test sets it. */
export const liveRoutes = {
  route: undefined as unknown,
  upstream: undefined as unknown,
};
export const env = {
  own: new Set<string>(),
  unknown: new Set<string>(),
  asked: 0,
  gate: undefined as Promise<void> | undefined,
  failure: undefined as Error | undefined,
};
