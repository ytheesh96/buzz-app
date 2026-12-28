// The Self-hosted harness's provider and the Machines page. The Self-hosted
// Agents plugin registers its type with this provider (readiness, and the
// setup dialog that adds a first machine or points at the Machines page), with
// no Harness defaults row. This module also adds the Machines dock page, which
// lists, adds and shares the buzz-host machines the app connects to. The page
// reads agents through the plugin's `buzzHostClient` service and sharing
// through the `sharing` machine service the plugin provides.
import type {
  AgentProvider,
  AgentProviderSnapshot,
} from "../features/agents/service";
import {
  dropForeignIrohRoutes,
  refreshAllRemoteMachines,
  remoteMachinesSnapshot,
  remoteMachineStatusesSnapshot,
  subscribeRemoteMachines,
  subscribeRemoteMachineStatuses,
} from "../features/agents/remote-machines";
import { startLocalBuzzHost } from "../features/agents/local-buzz-host";
import { MACHINES_PAGE_TARGET } from "../features/agents/machine-pairing";
import { startRemoteMachineDiscovery } from "../features/agents/remote-machine-discovery";
import type { PluginModule } from "../plugins/api";
import {
  pluginSwitches,
  subscribePluginSwitches,
} from "../plugins/installation-status";
import { startAgentWorkspaces } from "./machines/agent-workspaces";
import {
  appInvitePairingDeps,
  invitePairingHooks,
} from "./machines/invite-pairing";
import { provideInviteHooks } from "./moderation/invite-hooks";
import {
  type MachineClient,
  machineServicesSnapshot,
  provideMachineService,
} from "./machines/machine-services";
import { MachinesPage, SelfHostedSetUp } from "./machines/lazy";
import { startPluginSwitches } from "./machines/plugin-switches";
import { registerOneClaude } from "./one-claude";

const MACHINES_PAGE_ID = "machines";

/** A server rack, for the Machines dock entry. */
const MACHINES_ICON =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg>',
  );

/** Opens the Machines page, once the page and navigation are registered. */
let openMachinesPage: (() => void) | undefined;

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
  DialogBody: ({ onClose }) => (
    <SelfHostedSetUp onClose={onClose} openMachines={openMachinesPage} />
  ),
  // Machines has its own page; a setup step still opens the dialog.
  hideInDefaults: true,
};

/** The Self-hosted Agents plugin, with machine discovery, Host on this
 * computer and the Machines page. */
export function withSelfHostedProvider(module: PluginModule): PluginModule {
  return {
    ...module,
    apply(ctx) {
      const sources = {
        relay: ctx.reflect.get("relay"),
        communityReader: ctx.reflect.get("communityReader"),
      };
      ctx.effect(() => startRemoteMachineDiscovery(sources));
      void dropForeignIrohRoutes();
      // The communities a device pairing link can invite to (Add device).
      const { communityReader } = sources;
      if (communityReader)
        ctx.effect(() => provideMachineService("communities", communityReader));
      // Invites made in Community settings pair the joiner's device when one
      // of your machines serves the community's private link.
      ctx.effect(() =>
        provideInviteHooks(
          invitePairingHooks(appInvitePairingDeps(machineServicesSnapshot)),
        ),
      );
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
        if (relay) {
          scope.effect(() => startAgentWorkspaces({ relay, client }));
          // Which plugins are on here, for the tools of agents over there.
          scope.effect(() =>
            startPluginSwitches({
              relay,
              client,
              switches: () => pluginSwitches(ctx),
              subscribe: (listener) => subscribePluginSwitches(ctx, listener),
            }),
          );
        }
      });
      registerOneClaude(ctx, {
        relay: sources.relay,
        openMachines: () => openMachinesPage?.(),
      });
      ctx.inject(["pages", "navigation"], (scope) => {
        const navigator = scope.navigation;
        scope.effect(() => {
          const open = () => void navigator.open(MACHINES_PAGE_TARGET);
          openMachinesPage = open;
          return () => {
            if (openMachinesPage === open) openMachinesPage = undefined;
          };
        });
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
      return module.apply(ctx);
    },
  };
}
