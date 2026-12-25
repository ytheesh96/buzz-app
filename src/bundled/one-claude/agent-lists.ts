// The agents Buzz knows of and which AI its security reviews ask, for the parts
// here that sit outside the plugins that have them (`index.tsx` hands them over).
import { useEffect, useSyncExternalStore } from "react";
import type { AgentProtectionService } from "../../features/agent-protection/service";
import type { Agents } from "../../features/agents/service";

type AgentLists = Pick<Agents, "snapshot" | "subscribe">;
type Reviews = Pick<AgentProtectionService, "snapshot">;

let source: AgentLists | undefined;
let reviews: Reviews | undefined;
/** The plugin ids of the AIs that review, as `modelChoices` names them. */
let reviewing: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const changed = () => {
  for (const listener of [...listeners]) listener();
};

export const agentLists = () => source?.snapshot();
export const subscribeAgentLists = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function provideAgentLists(next: AgentLists): () => void {
  source = next;
  const stop = next.subscribe(changed);
  changed();
  return () => {
    stop();
    if (source === next) source = undefined;
    changed();
  };
}

/** A policy is its protection plugin's own; the model it asks is
 * `{ runtime: "<plugin id>", … }` somewhere in it. */
function runtimesIn(value: unknown, found: Set<string>) {
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value))
    if (key === "runtime" && typeof item === "string") found.add(item);
    else runtimesIn(item, found);
}

/** Which AIs review is saved natively and tells nobody, so it is read again
 * whenever something that shows it appears. */
export async function readReviews() {
  const from = reviews;
  const saved = await from?.snapshot().catch(() => undefined);
  if (from !== reviews) return;
  const found = new Set<string>();
  runtimesIn(saved?.defaults?.policy, found);
  for (const agent of saved?.agents ?? [])
    runtimesIn(agent.binding?.policy, found);
  if ([...found].sort().join() === [...reviewing].sort().join()) return;
  reviewing = found;
  changed();
}

export function provideReviews(next: Reviews): () => void {
  reviews = next;
  void readReviews();
  return () => {
    if (reviews !== next) return;
    reviews = undefined;
    void readReviews();
  };
}

export const reviewsWith = (plugin: string) => reviewing.has(plugin);

/** Whether a security review asks this plugin's AI. */
export function useReviewsWith(plugin: string): boolean {
  useEffect(() => void readReviews(), []);
  const get = () => reviewsWith(plugin);
  return useSyncExternalStore(subscribeAgentLists, get, get);
}
