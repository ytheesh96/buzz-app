// The agent runner: one queue per agent, its rate limit, mention and watch
// matching, due timers, the run deadline and the claim that lets exactly one
// host run each agent. It knows nothing of where it runs: everything it needs
// of the device, community and storage comes through its RunnerHost, so the
// desktop app and a standalone host run agents with the same code.

import { AgentRunnersCatchUp } from "./runner-catch-up";

export type { Revision } from "./runner-handle";
export { TIMEOUT_LIMIT_MS } from "./runner-limits";
export type {
  Connection,
  LiveCommunity,
  MentionDelivery,
  RunnerHost,
  RunnerMember,
} from "./runner-types";

/** The agent runners. Their code is split by area into a chain of abstract
 * classes, each extending the one before it:
 * - `runner-core.ts`
 * - `runner-resume.ts`
 * - `runner-turns.ts`
 * - `runner-wakes.ts`
 * - `runner-wake.ts`
 * - `runner-lifecycle.ts`
 * - `runner-control.ts`
 * - `runner-queue.ts`
 * - `runner-start.ts`
 * - `runner-delivery.ts`
 * - `runner-matching.ts`
 * - `runner-missed.ts`
 * - `runner-catch-up.ts`
 *
 * `runner-core.ts` holds every field and the constructor. Each later file
 * adds one group of methods. Core declares the methods it calls from later
 * files as `abstract`. */
export class AgentRunners extends AgentRunnersCatchUp {}
