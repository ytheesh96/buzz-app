// A computer with a scripted buzz-host, for Claude's tests.
import {
  createLocalBuzzHostController,
  type LocalHostStatus,
} from "../../features/agents/local-buzz-host";
import {
  addRemoteMachine,
  type RemoteMachine,
} from "../../features/agents/remote-machines";
import {
  type ClaudeCalls,
  type ClaudeStateDeps,
  createClaudeState,
} from "./claude-state";
import type { ClaudePluginSwitch } from "./plugin-switch";

export const KEY = "sk-ant-test-0123456789";
export const PAGE = "https://claude.ai/oauth/authorize?code=true&state=s3cret";

type Raw = Record<string, unknown>;

/** `claude.status` of a machine nobody set up. */
export const fresh = (change: Raw = {}): Raw => ({
  version: 1,
  on: false,
  agents: [],
  claude: { installed: false },
  signIn: {
    signedIn: null,
    method: null,
    subscription: false,
    key: { set: false },
  },
  install: { state: "idle" },
  attempt: { state: "idle" },
  pasteCode: false,
  ...change,
});

export const signedIn = (method = "subscription", change: Raw = {}) => ({
  signedIn: true,
  method,
  subscription: method === "subscription",
  key: { set: method === "api-key" },
  ...(method === "api-key" ? { source: "buzz" } : {}),
  ...change,
});

export function pluginSwitch(on: boolean) {
  let enabled = on;
  const listeners = new Set<() => void>();
  const plugin: ClaudePluginSwitch = {
    enabled: () => enabled,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    async set(next) {
      enabled = next;
      for (const listener of listeners) listener();
      return true;
    },
  };
  return plugin;
}

const LOCAL = "ws://127.0.0.1:8467";

export function addMachine(
  name: string,
  {
    url = `wss://${name.toLowerCase().replace(/\W+/g, "-")}.example`,
    claude = 1,
    own = false,
  }: {
    url?: string;
    claude?: number;
    /** Its signed status names the person as its owner. */
    own?: boolean;
  } = {},
): RemoteMachine {
  return addRemoteMachine({
    name,
    url,
    token: "bha_test",
    machineId: `id-${name}`,
    role: "admin",
    capabilities: claude ? { claude } : {},
    ...(own ? { checkedId: { machineId: `id-${name}`, same: true } } : {}),
  });
}

/**
 * This computer. `program`: its background program runs already. `answer`
 * scripts each call by machine name; a missing one fails like an old host.
 */
export function computer({
  program = true,
  plugin = false,
  claude = 1,
  supported = true,
  agents = [],
  watch = () => () => {},
  install = () => {},
  answer,
}: {
  program?: boolean;
  plugin?: boolean;
  /** 0: a buzz-host from before `claude.*`. */
  claude?: number;
  supported?: boolean;
  /** Its agents, as the background program lists them from outside. */
  agents?: LocalHostStatus["agents"];
  watch?: NonNullable<ClaudeStateDeps["watch"]>;
  /** Its background program's install; throws where that fails. */
  install?: (log: (line: string) => void) => void;
  answer(
    method: string,
    params: Raw,
    machine: string,
  ): unknown | Promise<unknown>;
}) {
  let running = program;
  let irohNodeId: string | undefined;
  const status = async () => ({
    supported,
    ...(supported ? {} : { unsupportedReason: "Not on this computer." }),
    installKind: running ? ("portable" as const) : ("none" as const),
    running,
    healthy: running,
    guestPort: 8467,
    loopbackUrl: LOCAL,
    url: LOCAL,
    machineId: "id-This computer",
    ...(irohNodeId ? { irohNodeId } : {}),
    tailscaleAvailable: false,
    tailscaleServeActive: false,
    hasUpToken: running,
    agents,
  });
  if (program) addMachine("This computer", { url: LOCAL, claude });
  const host = createLocalBuzzHostController({
    isTauri: () => true,
    status,
    up: async ({ onProgress }) => {
      install((line) => onProgress({ kind: "log", line }));
      running = true;
      addMachine("This computer", { url: LOCAL, claude });
      return {
        installKind: "portable",
        installed: true,
        url: LOCAL,
        loopbackUrl: LOCAL,
        token: "bha_test",
        machineId: "id-This computer",
      };
    },
    down: async () => {
      running = false;
      return { installKind: "portable", stopped: true };
    },
    probeMachine: async () => ({
      machineId: "id-This computer",
      role: "admin",
      agents: [],
      ...(claude ? { capabilities: { claude } } : {}),
    }),
    refreshMachine: async () => undefined,
  });
  const made: [method: string, params: Raw, machine: string][] = [];
  const calls: ClaudeCalls = {
    async call(machine, method, params = {}) {
      made.push([method, params, machine.name]);
      return answer(method, params, machine.name);
    },
    check: async (machine) => machine,
  };
  const state = createClaudeState({
    host,
    plugin: pluginSwitch(plugin),
    calls,
    watch,
  });
  return {
    state,
    host,
    made,
    /** Its Iroh key, known from now on. */
    irohReady(key: string) {
      irohNodeId = key;
    },
    /** The methods called so far, without the readings. */
    methods: () =>
      made
        .map(([method]) => method)
        .filter(
          (method) =>
            method !== "claude.status" && method !== "claude.progress",
        ),
  };
}
