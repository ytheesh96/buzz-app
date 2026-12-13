// The MCP server startup each app-server thread reports, for the Codex
// runtime (runtime.ts).
import type { AppServer } from "./rpc";
import {
  type McpList,
  mcpFailureNote,
  reportMcpFailures,
  untilMcpSettled,
} from "../../features/agents/mcp-servers";

export type Startup = {
  servers: Map<string, Readonly<{ status: string; error: string | null }>>;
  /** The agent's own servers it started with, once its agent is known. */
  expected?: readonly string[];
  /** Reports the thread's failures, once its agent is known. */
  report?: () => Readonly<Record<string, string>>;
  waited?: boolean;
};
/** Each app-server's threads' MCP servers as they start, from the moment it
 * says, which can be before `thread/start` answers. */
export const startups = new WeakMap<AppServer, Map<string, Startup>>();
/** Keeps each thread's MCP server startup, from app-server's own push
 * messages: asking it for status starts failed servers again. */
export function watchMcpStartup(rpc: AppServer) {
  const startup = new Map<string, Startup>();
  startups.set(rpc, startup);
  rpc.onMessage(({ method, params }) => {
    if (method !== "mcpServer/startupStatus/updated") return;
    const { threadId, name, status, error } = (params ?? {}) as Record<
      string,
      unknown
    >;
    if (typeof threadId !== "string" || typeof name !== "string") return;
    if (typeof status !== "string") return;
    const thread: Startup = startup.get(threadId) ?? { servers: new Map() };
    startup.set(threadId, thread);
    thread.servers.set(name, {
      status,
      error: typeof error === "string" ? error : null,
    });
    thread.report?.();
  });
}
/** Releases a thread, and what it knew of its servers: a resume starts
 * them again. */
export function releaseThread(rpc: AppServer, threadId: string) {
  startups.get(rpc)?.delete(threadId);
  // A status pushed while it unsubscribes would bring the entry back.
  return rpc
    .releaseThread(threadId)
    .finally(() => startups.get(rpc)?.delete(threadId));
}
export const failedOf = (thread: Startup) =>
  Object.fromEntries(
    [...thread.servers]
      .filter(([, s]) => s.status === "failed")
      .map(([name, s]) => [name, s.error ?? "unknown error"]),
  );
/** Has a thread report its agent's failed servers from now on. */
export function bindStartup(
  rpc: AppServer,
  threadId: string,
  agent: string,
  { list, values }: Readonly<{ list: McpList; values: Record<string, string> }>,
) {
  const known = startups.get(rpc);
  const startup: Startup = known?.get(threadId) ?? { servers: new Map() };
  known?.set(threadId, startup);
  startup.expected = list.servers.map((s) => s.name);
  startup.report = () =>
    reportMcpFailures(agent, list, failedOf(startup), values);
  startup.report();
}
/** A turn's context of the thread's failed servers. Its first turn waits,
 * briefly, for them to start, so the agent hears of one that failed. */
export async function mcpContext(
  rpc: AppServer,
  threadId: string,
  signal: AbortSignal,
) {
  const startup = startups.get(rpc)?.get(threadId);
  if (!startup) return {};
  const expected = startup.expected ?? [];
  if (expected.length && !startup.waited) {
    await untilMcpSettled(
      () =>
        expected.some(
          (name) =>
            (startup.servers.get(name)?.status ?? "starting") === "starting",
        ),
      signal,
    );
    startup.waited = true;
  }
  const note = mcpFailureNote(startup.report?.() ?? {});
  return note ? { "buzz.mcp": { kind: "application", value: note } } : {};
}
