// Turning Claude off on this computer: its always-on agents through its
// background program, and the ones Buzz runs itself through the plugin.
import type { Agents } from "../../features/agents/service";
import type { ClaudeSnapshot, ClaudeState } from "./claude-state";
import { names } from "./claude-status";
import { APP_CLAUDE_TYPE } from "./plugin-switch";

export type NamedAgent = Readonly<{
  pubkey: string;
  name: string;
  /** Where it runs, when that isn't this computer. */
  place?: string;
}>;

type AgentLists = Pick<ReturnType<Agents["snapshot"]>, "agents" | "running">;

/** This computer's Claude agents: always-on ones, then the ones Buzz runs. */
export function claudeAgentsHere(
  { here }: ClaudeSnapshot,
  agents: AgentLists | undefined,
  { running = false }: { running?: boolean } = {},
): readonly NamedAgent[] {
  const list = new Map<string, NamedAgent>();
  for (const agent of here.status?.agents ?? [])
    if (agent.running || (!running && !agent.leftStopped))
      list.set(agent.pubkey, { pubkey: agent.pubkey, name: agent.name });
  // The list also has the ones on the person's other devices.
  for (const agent of (running ? agents?.running : agents?.agents) ?? [])
    if (
      agent.type === APP_CLAUDE_TYPE &&
      agent.place === "here" &&
      !list.has(agent.pubkey)
    )
      list.set(agent.pubkey, { pubkey: agent.pubkey, name: agent.name });
  return [...list.values()];
}

/** Claude agents that go on, by machine. A machine that can't say which it
 * runs is left unnamed rather than left out. */
export const claudeAgentsElsewhere = ({ here, others }: ClaudeSnapshot) => ({
  agents: others.flatMap(({ machine, claude }) =>
    (claude.status?.on ? claude.status.agents : [])
      .filter((agent) => agent.running)
      .map(({ pubkey, name }) => ({ pubkey, name, place: machine.name })),
  ),
  unknown: [
    // A background program that is too old, or doesn't answer, goes on too.
    ...(here.machine && !here.status
      ? ["this computer's background program"]
      : []),
    ...others
      .filter(({ claude }) => !claude.status)
      .map(({ machine }) => machine.name),
  ],
});

/** Throws in plain words when something kept running. `stopped` hears each
 * always-on agent that did stop, then too. */
export async function turnOff(
  state: ClaudeState,
  stopped: (pubkey: string) => void = () => {},
): Promise<void> {
  const machine = await state.reachHere();
  const { status } = state.snapshot().here;
  // Off is saved even when an agent didn't stop, so trying again asks again.
  if (machine && (status?.on || status?.agents.some((a) => a.running))) {
    const answer = (await state.calls.call(
      machine,
      "claude.set",
      { enabled: false },
      60_000,
    )) as { stopped?: unknown; failed?: unknown };
    void state.read(machine.id);
    for (const agent of Array.isArray(answer?.stopped) ? answer.stopped : []) {
      const { pubkey } = (agent ?? {}) as { pubkey?: unknown };
      if (typeof pubkey === "string") stopped(pubkey);
    }
    const failed = (Array.isArray(answer?.failed) ? answer.failed : []).map(
      (agent) => String((agent as { name?: unknown })?.name ?? "an agent"),
    );
    if (failed.length)
      throw new Error(`Couldn't stop ${names(failed)}. Try again.`);
  }
  if (state.plugin.enabled() && !(await state.plugin.set(false)))
    throw new Error("Couldn't turn off Claude in Buzz. Try again.");
}
