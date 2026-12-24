// Whether each agent runs, as its own machine says. An agent that isn't
// running publishes nothing, and Buzz counts one that lives on a machine as
// online, so without this one that was turned off looks online again as soon as
// Buzz is reopened. A machine that doesn't answer says nothing either way.

import { machineForAgent } from "../../features/agents/remote-machines";

/** The states of buzz-host's `list` that tell; the others are on their way, or
 * the machine doesn't know. */
const RUNNING = new Map([
  ["active", true],
  ["activating", true],
  ["reloading", true],
  ["inactive", false],
  ["failed", false],
]);
/** How often a machine that doesn't push its changes is asked. */
const EVERY_MS = 60_000;

/** Tells this community's presence, now and on every change. Returns a stop. */
export function followRunning({ client, relay }) {
  let told;
  const tell = () => {
    const list = client.agents.snapshot();
    const presence = relay?.snapshot?.()?.session?.presence;
    if (!list || !presence?.reported) return;
    told = presence;
    for (const { pubkey, machineId, status } of list.agents) {
      const running = RUNNING.get(status);
      // Only the machine that has an agent speaks for it.
      if (running === undefined || machineForAgent(pubkey)?.id !== machineId)
        continue;
      presence.reported(pubkey, running, client.agents.loadedAt());
    }
  };
  const stops = [
    client.agents.subscribe(tell, { everyMs: EVERY_MS }),
    // Another community has its own.
    relay?.subscribe?.(() => {
      if (relay.snapshot()?.session?.presence !== told) tell();
    }),
  ];
  return () => {
    for (const stop of stops) stop?.();
  };
}
