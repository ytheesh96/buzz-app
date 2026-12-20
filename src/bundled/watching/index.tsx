import type { PluginModule } from "../../plugins/api";
import type { ClassifierAvailability } from "../../features/agents/attention-objects";
import type { Agents } from "../../features/agents/service";
import { type AttentionSetting, createTab } from "./Tab";
import { createHostedAttention } from "./hosted";

/** Local patch: what a hosted type's provider supplies for Buzz's own
 * Attention tab, in the shape of Buzz's agent service: a snapshot whose
 * `running` holds the agent with its attention fields, its subscription,
 * and `save` for the tab's edits (attention, attentionExpected, watchEnabled).
 * Its snapshot may say whether its message filters run (`classifier`). */
type AttentionSource = Pick<Agents, "snapshot" | "subscribe" | "save">;

export const inject = ["agents", "relay", "navigation"];
export const apply: PluginModule["apply"] = (ctx) => {
  const { agents, relay, navigation } = ctx;
  // Attention runs only while this plugin is on to show and control it.
  agents.controlAttention();
  const hosted = createHostedAttention(agents);
  // Turning the plugin off stops reads in flight and any still to start.
  ctx.effect(() => () => hosted.dispose());
  agents.registerTab({
    id: "watching",
    title: "Attention",
    // A hosted agent's attention runs with its provider, which may show it.
    when: (agent) =>
      agent.place === "here" ||
      (agent.place === "hosted" && hosted.shown(agent)),
    subscribe: hosted.subscribe,
    component: createTab({ agents, relay, navigation, hosted }),
  });
  // Local patch: the same tab for a hosted agent type whose provider keeps its
  // attention (buzz-host): ctx.reflect.get("attentionTab")?.create(source).
  ctx.provide?.("attentionTab", {
    version: 1,
    create: (source: AttentionSource, setting?: AttentionSetting) =>
      createTab(
        {
          agents: {
            snapshot: source.snapshot,
            subscribe: source.subscribe,
            save: source.save,
            presentWatch: agents.presentWatch,
            // Whether the source's own machine runs message filters.
            classifier: (): ClassifierAvailability =>
              (source.snapshot() as { classifier?: ClassifierAvailability })
                .classifier ?? "unavailable",
            // Its tab is for the source's own agent, never upstream's hosted read.
            hostedAttention: () => undefined,
          } as unknown as Agents,
          relay,
          navigation,
        },
        setting,
      ),
  });
};
