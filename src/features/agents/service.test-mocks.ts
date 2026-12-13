// State the agents service test files' module mocks share with their tests.
// Each test file's `vi.mock` factories import it, so a factory and the tests
// in its file see the same objects.
import { vi } from "vitest";
import type { AgentConfigStore } from "./agent-config";

/** Owner messages a test treats as the relay's verified records. */
export const proven = new WeakSet<object>();
export const leaveChannels = vi.fn();
// The viewer's kind 30177 records, as the community's outbox writes them.
export const records = {
  publish: vi.fn(),
  remove: vi.fn(),
  removeAgent: vi.fn(),
  unshare: vi.fn(),
};
// Each community's config channels, when a test brings them up: the service's
// own wiring, with the relay's channel work stubbed.
export const coordinators = {
  make: undefined as
    | undefined
    | ((
        community: string,
        store: AgentConfigStore,
        changed?: () => void,
      ) => unknown),
};
