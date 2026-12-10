// The Self-hosted harness's provider and the Machines page. The Remote Agents
// plugin registers the type; this build gives it a provider (readiness, and
// the machine dialog Create agent's Set up opens) with no Harness defaults
// row, and adds the Machines dock page, which lists, adds and shares the
// buzz-host machines the app connects to. The page reads agents through the
// plugin's `buzzHostClient` service and sharing through the type's
// `machineSharing`.
import type { Context } from "@deepseek-ai/cordis";
import { RemoteMachinesManager } from "../app/RemoteMachinesSettings";
import type {
  AgentProvider,
  AgentProviderSnapshot,
} from "../features/agents/service";
import {
  refreshAllRemoteMachines,
  remoteMachinesSnapshot,
  remoteMachineStatusesSnapshot,
  subscribeRemoteMachines,
  subscribeRemoteMachineStatuses,
} from "../features/agents/remote-machines";
import { startLocalBuzzHost } from "../features/agents/local-buzz-host";
import { startRemoteMachineDiscovery } from "../features/agents/remote-machine-discovery";
import { startSshTunnelSupervision } from "../features/agents/ssh-machines";
import type { PluginModule } from "../plugins/api";
import { CloudIcon } from "../shared/design-system/icons";
import { startAgentWorkspaces } from "./machines/agent-workspaces";
import {
  type MachineClient,
  type MachineSharing,
  provideMachineService,
} from "./machines/machine-services";
import { MACHINES_PAGE_ID, MachinesPage } from "./machines/MachinesPage";

/** A server rack, for the Machines dock entry. */
const MACHINES_ICON =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg>',
  );

/** The type id the Remote Agents plugin registers for Self-hosted agents. */
const SELF_HOSTED_TYPE_ID = "omarchy";

let cached:
  | Readonly<{
      machines: ReturnType<typeof remoteMachinesSnapshot>;
      statuses: ReturnType<typeof remoteMachineStatusesSnapshot>;
      snapshot: AgentProviderSnapshot;
    }>
  | undefined;

function snapshot(): AgentProviderSnapshot {
  const machines = remoteMachinesSnapshot();
  const statuses = remoteMachineStatusesSnapshot();
  if (cached?.machines === machines && cached.statuses === statuses)
    return cached.snapshot;
  const offline = machines.filter(
    (machine) => statuses[machine.id]?.state === "offline",
  );
  // Never status-only: the dialog is where machines are added and fixed.
  const next: AgentProviderSnapshot = Object.freeze(
    machines.length === 0
      ? {
          readiness: "attention",
          attentionLabel: "Connect a machine",
          attentionDescription:
            "Connect a Linux or macOS machine running buzz-host.",
        }
      : offline.length === machines.length
        ? {
            readiness: "attention",
            attentionLabel: "Manage machines",
            attentionDescription:
              machines.length === 1
                ? `${machines[0]?.name} is offline.`
                : "None of your machines are reachable.",
          }
        : { readiness: "ready" },
  );
  cached = { machines, statuses, snapshot: next };
  return next;
}

export const selfHostedProvider: AgentProvider = {
  snapshot,
  subscribe(listener) {
    const stopMachines = subscribeRemoteMachines(listener);
    const stopStatuses = subscribeRemoteMachineStatuses(listener);
    return () => {
      stopMachines();
      stopStatuses();
    };
  },
  check: () =>
    remoteMachinesSnapshot().length > 0
      ? refreshAllRemoteMachines()
      : undefined,
  DialogBody: RemoteMachinesManager,
  // Machines has its own page; Create agent's Set up still opens the dialog.
  hideInDefaults: true,
};

/** The plugin's context, except that its Self-hosted type registers with
 * this provider and icon. Everything else reaches the real context. */
function withProvider(ctx: Context): Context {
  const forward = <T extends object>(target: T, key: PropertyKey) => {
    const value = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  };
  return new Proxy(ctx, {
    get(target, key) {
      if (key !== "agents") return forward(target, key);
      const agents = target.agents;
      return new Proxy(agents, {
        get(target, key) {
          if (key !== "register") return forward(target, key);
          return (type: Parameters<typeof agents.register>[0]) => {
            if (type?.id !== SELF_HOSTED_TYPE_ID) return target.register(type);
            // The Machines page's Share dialog reads and writes through this.
            const sharing = (type as { machineSharing?: MachineSharing })
              .machineSharing;
            if (sharing)
              ctx.effect(() => provideMachineService("sharing", sharing));
            return target.register({
              ...type,
              icon: CloudIcon,
              provider: selfHostedProvider,
            });
          };
        },
      });
    },
  });
}

/** The Remote Agents plugin, with the Self-hosted provider attached. */
export function withSelfHostedProvider(module: PluginModule): PluginModule {
  return {
    ...module,
    apply(ctx) {
      const sources = {
        relay: ctx.reflect.get("relay"),
        communityReader: ctx.reflect.get("communityReader"),
      };
      ctx.effect(startSshTunnelSupervision);
      ctx.effect(() => startRemoteMachineDiscovery(sources));
      // "Host on this computer": starts in the background only while it is on.
      ctx.effect(() => startLocalBuzzHost(sources));
      // The plugin's buzz-host client, for each machine's agents.
      ctx.inject(["buzzHostClient"], (scope) => {
        const client = (scope as unknown as { buzzHostClient?: MachineClient })
          .buzzHostClient;
        if (!client) return;
        scope.effect(() => provideMachineService("client", client));
        // Its agents' requests to use your sidebar Workspaces.
        const { relay } = sources;
        if (relay) scope.effect(() => startAgentWorkspaces({ relay, client }));
      });
      ctx.inject(["pages", "navigation"], (scope) => {
        const navigator = scope.navigation;
        scope.pages.register({
          id: MACHINES_PAGE_ID,
          title: "Machines",
          layout: "workspace",
          primary: true,
          placement: "dock",
          icon: MACHINES_ICON,
          component: () => (
            <MachinesPage relay={sources.relay} navigator={navigator} />
          ),
        });
      });
      return module.apply(withProvider(ctx));
    },
  };
}
