// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { LOCAL_BUZZ_HOST_ENABLED_KEY } from "../../features/agents/local-buzz-host";
import {
  addRemoteMachine,
  resetRemoteMachinesCache,
  updateRemoteMachine,
} from "../../features/agents/remote-machines";
import { signInAddress } from "./claude-status";
import { addMachine, computer, fresh, KEY, PAGE, signedIn } from "./testing";
import { claudeAgentsHere, turnOff } from "./turn-off";
import { createTurnOn } from "./turn-on";

beforeEach(() => {
  localStorage.clear();
  resetRemoteMachinesCache();
});

const wait = () => Promise.resolve();

/** A buzz-host that installs, then signs in the way `outcome` says. */
function scripted({
  installed = false,
  outcome = { state: "done" } as Record<string, unknown>,
  downloads = [
    { state: "downloading", percent: 62 },
    { state: "done" },
  ] as Record<string, unknown>[],
  signIn = undefined as Record<string, unknown> | undefined,
} = {}) {
  let status = fresh({ claude: { installed }, ...(signIn && { signIn }) });
  let install: Record<string, unknown> = { state: "idle" };
  let attempt: Record<string, unknown> = { state: "idle" };
  const left = [...downloads];
  return (method: string, params: Record<string, unknown>) => {
    switch (method) {
      case "claude.status":
        return status;
      case "claude.progress": {
        install = left.shift() ?? install;
        if (install.state === "done")
          status = { ...status, claude: { installed: true } };
        const answer = { install, attempt };
        if (attempt.state === "waiting") {
          attempt = outcome;
          if (outcome.state === "done")
            status = {
              ...status,
              signIn: {
                ...signedIn(),
                key: (status.signIn as { key: unknown }).key,
              },
            };
        }
        return answer;
      }
      case "claude.install.start":
        return { state: "downloading", percent: 0 };
      case "claude.set":
        status = { ...status, on: params.enabled };
        return { on: params.enabled, started: [], failed: [] };
      case "claude.signin.start":
        attempt = { state: "waiting", url: PAGE };
        return attempt;
      case "claude.key.set":
        status = { ...status, signIn: signedIn("api-key") };
        return { key: { set: true } };
      case "claude.key.remove":
        status = { ...status, signIn: signedIn() };
        return { removed: true, key: { set: false } };
      default:
        return {};
    }
  };
}

it("installs what is missing, turns Claude on, then signs in without keeping the address", async () => {
  const { state, methods } = computer({ program: false, answer: scripted() });
  const openUrl = vi.fn(async () => {});
  const flow = createTurnOn(undefined, { state, openUrl, wait });
  const seen: string[] = [];
  flow.subscribe(() => seen.push(JSON.stringify(flow.snapshot())));

  // One press starts all of it.
  await flow.open();
  expect(methods()).toEqual(["claude.install.start", "claude.set"]);
  expect(state.plugin.enabled()).toBe(true);
  expect(flow.snapshot().step).toBe("sign-in");
  expect(seen.some((shown) => shown.includes('"percent":62'))).toBe(true);

  await flow.subscription();
  expect(openUrl).toHaveBeenCalledExactlyOnceWith(PAGE);
  expect(flow.snapshot()).toMatchObject({
    step: "done",
    status: { on: true, method: "subscription" },
  });
  expect(seen.join()).not.toContain("s3cret");
});

it("skips the sign-in when Claude is there and signed in", async () => {
  const { state, methods } = computer({
    answer: scripted({ installed: true, signIn: signedIn() }),
  });
  const stop = state.subscribe(() => {});
  await state.refresh();
  const flow = createTurnOn(undefined, { state, wait });
  flow.open();
  await vi.waitFor(() => expect(flow.snapshot().step).toBe("done"));
  expect(flow.snapshot().alreadySignedIn).toBe(true);
  expect(methods()).toEqual(["claude.set"]);
  stop();
});

it("keeps where a failed download stopped, and tries again", async () => {
  const { state } = computer({
    answer: scripted({
      downloads: [
        { state: "downloading", percent: 62 },
        { state: "failed", error: "fetch failed" },
        { state: "done" },
      ],
    }),
  });
  const flow = createTurnOn(undefined, { state, wait });
  await flow.open();
  expect(flow.snapshot()).toMatchObject({
    step: "download-failed",
    install: { state: "failed", percent: 62 },
  });
  // The window says what to do; "fetch failed" says nothing.
  expect(flow.snapshot().error).toBeUndefined();
  await flow.turnOn();
  expect(flow.snapshot().step).toBe("sign-in");
});

it("offers the API key after a sign-in that ran out, and never shows it", async () => {
  const { state, made } = computer({
    answer: scripted({ installed: true, outcome: { state: "timed-out" } }),
  });
  const flow = createTurnOn(undefined, {
    state,
    openUrl: async () => {},
    wait,
  });
  const seen: string[] = [];
  flow.subscribe(() => seen.push(JSON.stringify(flow.snapshot())));
  await flow.turnOn();
  await flow.subscription();
  expect(flow.snapshot().step).toBe("sign-in-failed");
  flow.useKey();
  expect(await flow.saveKey(` ${KEY} `)).toBe(true);
  expect(made).toContainEqual([
    "claude.key.set",
    { key: KEY },
    "This computer",
  ]);
  expect(flow.snapshot()).toMatchObject({
    step: "done",
    status: { method: "api-key", keySaved: true },
  });
  expect(seen.join()).not.toContain(KEY);
});

it("keeps the key out of a refusal that quotes it", async () => {
  const answer = scripted({ installed: true });
  const { state } = computer({
    answer: (method, params) => {
      if (method === "claude.key.set")
        throw new Error(`${params.key} isn't an Anthropic API key`);
      return answer(method, params);
    },
  });
  const flow = createTurnOn(undefined, { state, wait });
  await flow.turnOn();
  flow.useKey();
  expect(await flow.saveKey(KEY)).toBe(false);
  expect(flow.snapshot()).toMatchObject({
    step: "key",
    busy: false,
    error: "the key isn't an Anthropic API key",
  });
});

it("replaces a saved key when the subscription is chosen, since the key would win", async () => {
  const { state, methods } = computer({
    answer: scripted({ installed: true, signIn: signedIn("api-key") }),
  });
  const stop = state.subscribe(() => {});
  await state.refresh();
  const flow = createTurnOn(undefined, {
    state,
    openUrl: async () => {},
    wait,
  });
  flow.open("sign-in");
  await flow.subscription();
  expect(methods()).toEqual(["claude.signin.start", "claude.key.remove"]);
  expect(flow.snapshot()).toMatchObject({
    step: "done",
    status: { method: "subscription" },
  });
  stop();
});

it("takes over a sign-in left waiting", async () => {
  const answer = scripted({ installed: true });
  let waiting = true;
  const { state, methods } = computer({
    answer: (method, params) => {
      if (method === "claude.signin.cancel") waiting = false;
      if (method === "claude.signin.start" && waiting)
        throw new Error("A sign-in is already waiting. Cancel it first.");
      return answer(method, params);
    },
  });
  const flow = createTurnOn(undefined, {
    state,
    openUrl: async () => {},
    wait,
  });
  await flow.turnOn();
  await flow.subscription();
  expect(methods()).toEqual([
    "claude.set",
    "claude.signin.start",
    "claude.signin.cancel",
    "claude.signin.start",
  ]);
  expect(flow.snapshot().step).toBe("done");
});

it("stops the download and the background program it started on Cancel", async () => {
  let release = () => {};
  const { state, host, methods } = computer({
    program: false,
    answer: scripted({
      downloads: [{ state: "downloading", percent: 10 }],
    }),
  });
  const flow = createTurnOn(undefined, {
    state,
    wait: () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  });
  const run = flow.open();
  await vi.waitFor(() => expect(methods()).toContain("claude.install.start"));
  await vi.waitFor(() =>
    expect(flow.snapshot().install?.state).toBe("downloading"),
  );
  await flow.cancel();
  release();
  await run;
  expect(methods()).toEqual(["claude.install.start", "claude.install.cancel"]);
  expect(host.snapshot()).toMatchObject({
    enabled: false,
    status: { running: false },
  });
  expect(flow.snapshot().step).toBe("idle");
  expect(state.plugin.enabled()).toBe(false);
});

it("says an older buzz-host needs an update instead of trying", async () => {
  const { state, methods } = computer({
    claude: 0,
    answer: () => {
      throw new Error("not called");
    },
  });
  const flow = createTurnOn(undefined, { state, wait });
  await flow.turnOn();
  expect(flow.snapshot().step).toBe("old");
  expect(methods()).toEqual([]);
});

it("turns another machine on without touching this computer", async () => {
  const mini = addMachine("Mac mini", { own: true });
  const { state, made } = computer({
    program: false,
    answer: scripted({ installed: true }),
  });
  const flow = createTurnOn(mini.id, { state, wait });
  await flow.turnOn();
  expect(flow.snapshot().step).toBe("sign-in");
  expect(state.plugin.enabled()).toBe(false);
  await flow.checkAgain();
  expect(flow.snapshot()).toMatchObject({
    step: "sign-in",
    error: "Not signed in there yet.",
  });
  await flow.saveKey(KEY);
  expect(flow.snapshot().step).toBe("done");
  expect(new Set(made.map(([, , machine]) => machine))).toEqual(
    new Set(["Mac mini"]),
  );
});

it("says it is starting agents, and takes that back on Cancel", async () => {
  const answer = scripted({ installed: true });
  let release = () => {};
  const { state, made } = computer({
    answer: async (method, params) => {
      if (method === "claude.set" && params.enabled)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return answer(method, params);
    },
  });
  const flow = createTurnOn(undefined, { state, wait });
  const run = flow.turnOn();
  await vi.waitFor(() =>
    expect(flow.snapshot()).toMatchObject({ step: "working", starting: true }),
  );
  const cancelled = flow.cancel();
  expect(flow.snapshot().starting).toBeUndefined();
  release();
  await Promise.all([run, cancelled]);
  expect(
    made.flatMap(([method, params]) =>
      method === "claude.set" ? [params.enabled] : [],
    ),
  ).toEqual([true, false]);
  expect(flow.snapshot().step).toBe("idle");
  expect(state.plugin.enabled()).toBe(false);
});

it("says a slow switch to the subscription is under way", async () => {
  const answer = scripted({
    installed: true,
    signIn: signedIn("api-key", { subscription: true }),
  });
  let release = () => {};
  const { state, methods } = computer({
    answer: async (method, params) => {
      if (method === "claude.key.remove")
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return answer(method, params);
    },
  });
  const stop = state.subscribe(() => {});
  await state.refresh();
  const flow = createTurnOn(undefined, { state, wait });
  flow.open("sign-in");
  const run = flow.subscription();
  // The login is there already, so no page opens.
  await vi.waitFor(() => expect(methods()).toEqual(["claude.key.remove"]));
  expect(flow.snapshot().step).toBe("finishing");
  release();
  await run;
  expect(flow.snapshot()).toMatchObject({
    step: "done",
    viaSubscription: true,
  });
  stop();
});

it.each([
  ["program-failed", false],
  ["sign-in-failed", true],
])(
  "ends as %s when the background program restarts midway",
  async (step, installed) => {
    const answer = scripted({ installed });
    const { state } = computer({
      answer: (method, params) =>
        method === "claude.progress"
          ? { install: { state: "idle" }, attempt: { state: "idle" } }
          : answer(method, params),
    });
    const flow = createTurnOn(undefined, {
      state,
      wait,
      openUrl: async () => {},
    });
    await state.host.refresh();
    await flow.turnOn();
    if (installed) await flow.subscription();
    expect(flow.snapshot()).toMatchObject({
      step,
      error: expect.stringContaining("restarted"),
    });
  },
);

it("follows an install that is already going", async () => {
  const answer = scripted();
  const { state, methods } = computer({
    answer: (method, params) => {
      const given = answer(method, params) as Record<string, unknown>;
      return method === "claude.status"
        ? { ...given, install: { state: "downloading", percent: 40 } }
        : given;
    },
  });
  await state.host.refresh();
  const flow = createTurnOn(undefined, { state, wait });
  await flow.turnOn();
  expect(flow.snapshot().step).toBe("sign-in");
  expect(methods()).toEqual(["claude.set"]);
});

it("sends the key to this computer when another machine claims to be it", async () => {
  addRemoteMachine({
    name: "Friend",
    url: "wss://friend.example",
    token: "bha_test",
    role: "admin",
    machineId: "id-This computer",
    capabilities: { claude: 1 },
  });
  const { state, made } = computer({ answer: scripted({ installed: true }) });
  await state.host.refresh();
  const flow = createTurnOn(undefined, { state, wait });
  await flow.turnOn();
  await flow.saveKey(KEY);
  expect(flow.snapshot().step).toBe("done");
  expect(new Set(made.map(([, , machine]) => machine))).toEqual(
    new Set(["This computer"]),
  );
});

it("keeps the key once this computer's entry leads elsewhere", async () => {
  const { state, made } = computer({ answer: scripted({ installed: true }) });
  await state.host.refresh();
  const flow = createTurnOn(undefined, { state, wait });
  await flow.turnOn();
  const id = state.hereMachine()?.id ?? "";
  updateRemoteMachine(id, {
    routes: [
      { type: "iroh", nodeId: "friendnode12345678" },
      { type: "wss", url: "ws://127.0.0.1:8467" },
    ],
  });
  made.length = 0;
  expect(await flow.saveKey(KEY)).toBe(false);
  expect(made).toEqual([]);
});

it("asks an agent that didn't stop to stop again", async () => {
  let on = true;
  let stuck = true;
  const scout = { pubkey: "a".repeat(64), name: "Scout" };
  const { state } = computer({
    answer: (method, params) => {
      if (method !== "claude.set")
        return fresh({ on, agents: [{ ...scout, running: stuck || on }] });
      on = params.enabled as boolean;
      return { on, failed: stuck ? [scout] : [] };
    },
  });
  const stop = state.subscribe(() => {});
  await state.refresh();
  await expect(turnOff(state)).rejects.toThrow("Couldn't stop Scout");
  await vi.waitFor(() => expect(state.snapshot().here.status?.on).toBe(false));
  await expect(turnOff(state)).rejects.toThrow("Couldn't stop Scout");
  stuck = false;
  await turnOff(state);
  await vi.waitFor(() =>
    expect(state.snapshot().here.status?.agents[0]?.running).toBe(false),
  );
  stop();
});

it.each([
  ["That code wasn't accepted. See", "Claude didn't accept that sign-in."],
  ["Request failed with status code 400", "Claude didn't accept that sign-in."],
  ["getaddrinfo ENOTFOUND claude.ai", "Claude couldn't be reached."],
  [
    "Something new. See https://claude.ai/x?state=s3cret for",
    "Claude couldn't sign in. Try again.",
  ],
  ["Something new. See", "Claude couldn't sign in. Try again."],
])("says %j in its own words", async (error, said) => {
  const answer = scripted({ installed: true });
  const { state } = computer({
    answer: (method, params) =>
      method === "claude.signin.start"
        ? { state: "failed", error }
        : answer(method, params),
  });
  await state.host.refresh();
  const flow = createTurnOn(undefined, { state, wait });
  await flow.turnOn();
  await flow.subscription();
  const { step, error: shown = "" } = flow.snapshot();
  expect(step).toBe("sign-in-failed");
  expect(shown.startsWith(said)).toBe(true);
  expect(shown).toMatch(/[a-z]\.$/);
  expect(shown).not.toMatch(/:\/\/|See/);
});

it.each([
  [
    "Could not download buzz-host checksums: error sending request for url (https://x.example/SHA256SUMS)",
    "Check your internet connection, then try again.",
  ],
  [
    "Download interrupted: error decoding response body",
    "Check your internet connection, then try again.",
  ],
  [
    "Could not write download file: No space left on device (os error 28)",
    "There isn't enough free space on this computer. Free up about 1 GB, then try again.",
  ],
  [
    "Could not download buzz-host-linux-x64.tar.gz (HTTP 503).",
    "The download isn't available right now. Try again later.",
  ],
  [
    "Checksum mismatch for buzz-host-linux-arm64.tar.gz: expected 0a1b, got 2c3d.",
    "The download was damaged, so nothing was installed. Try again. If it happens again, try later or on another network.",
  ],
])("says plainly why its program didn't download: %j", async (text, said) => {
  let broken = true;
  const { state } = computer({
    program: false,
    install: () => {
      if (broken) throw new Error(text);
    },
    answer: scripted({ installed: true }),
  });
  const flow = createTurnOn(undefined, { state, wait });
  await flow.open();
  expect(flow.snapshot()).toMatchObject({
    step: "program-failed",
    error: said,
    detail: text,
  });
  broken = false;
  await flow.turnOn();
  expect(flow.snapshot().step).toBe("sign-in");
  expect(flow.snapshot()).not.toHaveProperty("detail");
});

it("finds a full disk while unpacking, and shows what it doesn't know as it came", async () => {
  let fail = (log: (line: string) => void) => {
    log("tar: node: Cannot write: No space left on device");
    log("tar: Exiting with failure status due to previous errors");
    throw new Error(
      "Could not extract buzz-host bundle: tar: Exiting with failure status due to previous errors",
    );
  };
  const { state } = computer({
    program: false,
    install: (log) => fail(log),
    answer: scripted(),
  });
  const flow = createTurnOn(undefined, { state, wait });
  await flow.open();
  expect(flow.snapshot().error).toMatch(/^There isn't enough free space/);
  expect(flow.snapshot().detail).toMatch(/No space left/);
  fail = () => {
    throw new Error("Unsafe path in buzz-host bundle: ../x");
  };
  await flow.turnOn();
  expect(flow.snapshot().error).toBe("Unsafe path in buzz-host bundle: ../x");
  expect(flow.snapshot()).not.toHaveProperty("detail");
});

it("opens only a plain address of Anthropic's own pages", () => {
  const opens = (url: string) => signInAddress({ state: "waiting", url });
  expect(opens(PAGE)).toBe(PAGE);
  expect(opens("https://claude.ai:8443/oauth/authorize")).toBeUndefined();
  expect(opens("https://claude.example/oauth/authorize")).toBeUndefined();
});

it("never shows the address when the browser doesn't open", async () => {
  const { state } = computer({ answer: scripted({ installed: true }) });
  await state.host.refresh();
  const flow = createTurnOn(undefined, {
    state,
    wait,
    openUrl: async (url) => {
      throw new Error(`Command open "${url}" failed`);
    },
  });
  await flow.turnOn();
  await flow.subscription();
  expect(flow.snapshot().step).toBe("sign-in-failed");
  expect(JSON.stringify(flow.snapshot())).not.toContain("claude.ai");
});

it("leaves nothing on when it is closed after a failure", async () => {
  const answer = scripted();
  const pc = computer({
    program: false,
    answer: (method, params) =>
      method === "claude.progress"
        ? { install: { state: "failed", error: "No space" } }
        : answer(method, params),
  });
  const flow = createTurnOn(undefined, { state: pc.state, wait });
  await flow.turnOn();
  expect(flow.snapshot().step).toBe("download-failed");
  expect(pc.host.snapshot().enabled).toBe(true);
  await flow.close();
  expect(pc.host.snapshot()).toMatchObject({ enabled: false });
  expect(pc.host.snapshot().status?.running).toBe(false);
});

it("leaves a background program on that ran before its state was known", async () => {
  const answer = scripted();
  const pc = computer({
    answer: (method, params) =>
      method === "claude.progress"
        ? { install: { state: "failed", error: "No space" } }
        : answer(method, params),
  });
  expect(pc.host.snapshot().status).toBeNull();
  const flow = createTurnOn(undefined, { state: pc.state, wait });
  await flow.turnOn();
  expect(flow.snapshot().step).toBe("download-failed");
  await flow.close();
  await pc.host.refresh();
  expect(pc.host.snapshot().status?.running).toBe(true);
});

it("turns on again after a Close that was still putting things back", async () => {
  let full = true;
  const answer = scripted({ signIn: signedIn() });
  const pc = computer({
    program: false,
    answer: (method, params) =>
      full && method === "claude.progress"
        ? { install: { state: "failed", error: "No space" } }
        : answer(method, params),
  });
  const flow = createTurnOn(undefined, { state: pc.state, wait });
  await flow.turnOn();
  full = false;
  const closed = flow.close();
  await flow.turnOn();
  await closed;
  await pc.host.refresh();
  expect(flow.snapshot().step).toBe("done");
  expect(pc.host.snapshot()).toMatchObject({ enabled: true });
  expect(pc.host.snapshot().status?.running).toBe(true);
});

it("waits for the first Cancel also after a second one", async () => {
  let downloads = false;
  let letGo = () => {};
  const held = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  const answer = scripted({ signIn: signedIn() });
  const pc = computer({
    program: false,
    answer: async (method, params) => {
      if (method === "claude.install.cancel") await held;
      if (!downloads && method === "claude.progress")
        return { install: { state: "downloading" } };
      return answer(method, params);
    },
  });
  const flow = createTurnOn(undefined, {
    state: pc.state,
    wait: () => new Promise((resolve) => setTimeout(resolve, 1)),
  });
  void flow.turnOn();
  await vi.waitFor(() =>
    expect(flow.snapshot().install?.state).toBe("downloading"),
  );
  const first = flow.cancel();
  void flow.turnOn();
  const second = flow.cancel();
  downloads = true;
  const again = flow.turnOn();
  setTimeout(letGo, 20);
  await Promise.all([first, second, again]);
  await pc.host.refresh();
  expect(flow.snapshot().step).toBe("done");
  expect(pc.host.snapshot().status?.running).toBe(true);
});

it("starts no agent once it is cancelled while the plugin turns on", async () => {
  // On already, so Cancel leaves the program itself running.
  localStorage.setItem(LOCAL_BUZZ_HOST_ENABLED_KEY, "true");
  const pc = computer({
    program: false,
    agents: [
      {
        pubkey: "a".repeat(64),
        name: "Harbor",
        runtime: "claude",
        state: "inactive",
      },
    ],
    answer: () =>
      fresh({
        on: true,
        claude: { installed: true },
        signIn: signedIn(),
        agents: [{ pubkey: "a".repeat(64), name: "Harbor", running: false }],
      }),
  });
  let letGo = () => {};
  const set = pc.state.plugin.set;
  const plugin = vi.fn(async (on: boolean) => {
    await new Promise<void>((resolve) => {
      letGo = resolve;
    });
    return set(on);
  });
  Object.assign(pc.state.plugin, { set: plugin });
  await pc.host.refresh();
  const flow = createTurnOn(undefined, { state: pc.state, wait });
  const run = flow.open();
  await vi.waitFor(() => expect(plugin).toHaveBeenCalled());
  const cancelled = flow.cancel();
  letGo();
  await Promise.all([run, cancelled]);
  expect(pc.methods()).not.toContain("restart");
});

it("starts the agents that stopped with the background program, also after its update", async () => {
  const harbor = { pubkey: "a".repeat(64), name: "Harbor" };
  let running = false;
  const pc = computer({
    program: false,
    claude: 0,
    agents: [
      { ...harbor, runtime: "claude", state: "inactive" },
      {
        pubkey: "b".repeat(64),
        name: "Other AI",
        runtime: "hermes",
        state: "inactive",
      },
    ],
    // It has a Claude agent, so Claude counts as on: `claude.set` starts none.
    answer: (method) => {
      if (method === "restart") running = true;
      return fresh({
        on: true,
        claude: { installed: true },
        signIn: signedIn(),
        agents: [{ ...harbor, running }],
      });
    },
  });
  const stop = pc.state.subscribe(() => {});
  await pc.host.refresh();
  const flow = createTurnOn(undefined, { state: pc.state, wait });
  await flow.open();
  expect(flow.snapshot().step).toBe("old");
  updateRemoteMachine(pc.state.hereMachine()?.id ?? "", {
    capabilities: { claude: 1 },
  });
  await vi.waitFor(() => expect(pc.state.snapshot().here.state).toBe("on"));

  flow.open();
  await vi.waitFor(() =>
    expect(flow.snapshot()).toMatchObject({
      step: "done",
      status: { agents: [{ name: "Harbor", running: true }] },
    }),
  );
  expect(pc.made.filter(([method]) => method === "restart")).toEqual([
    ["restart", { pubkey: harbor.pubkey }, "This computer"],
  ]);
  stop();
});

it.each([
  ["the background program was stopped", false],
  ["Claude was turned off", true],
])(
  "leaves an agent off that was stopped by hand before %s",
  async (_, program) => {
    const agents = [
      { pubkey: "a".repeat(64), name: "Harbor", leftStopped: true },
      { pubkey: "b".repeat(64), name: "Scout" },
    ];
    let on = !program;
    const pc = computer({
      program,
      agents: agents.map((agent) => ({
        leftStopped: false,
        ...agent,
        runtime: "claude",
        state: "inactive",
      })),
      answer: (method, params) => {
        if (method === "claude.set") on = Boolean(params.enabled);
        return fresh({
          on,
          claude: { installed: true },
          signIn: signedIn(),
          agents: agents.map(({ leftStopped, ...agent }) => ({
            ...agent,
            running: false,
            ...(leftStopped && !on ? { leftStopped } : {}),
          })),
        });
      },
    });
    const stop = pc.state.subscribe(() => {});
    await pc.state.refresh();
    expect(
      claudeAgentsHere(pc.state.snapshot(), undefined).map(({ name }) => name),
    ).toEqual(program ? ["Scout"] : []);
    const flow = createTurnOn(undefined, { state: pc.state, wait });
    await flow.open();
    expect(flow.snapshot().step).toBe("done");
    expect(
      pc.made.flatMap(([method, params]) =>
        method === "restart" ? [params.pubkey] : [],
      ),
    ).toEqual(program ? [] : ["b".repeat(64)]);
    stop();
  },
);

it("still stops what it started when it is opened again during Cancel", async () => {
  let release = () => {};
  const answer = scripted({
    downloads: [{ state: "downloading", percent: 10 }],
  });
  const pc = computer({
    program: false,
    answer: async (method, params) => {
      if (method === "claude.install.cancel")
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return answer(method, params);
    },
  });
  const flow = createTurnOn(undefined, {
    state: pc.state,
    wait: () => new Promise(() => {}),
  });
  void flow.open();
  await vi.waitFor(() =>
    expect(flow.snapshot().install?.state).toBe("downloading"),
  );
  const cancelled = flow.cancel();
  await vi.waitFor(() =>
    expect(pc.methods()).toContain("claude.install.cancel"),
  );
  flow.open();
  release();
  await cancelled;
  expect(pc.host.snapshot()).toMatchObject({
    enabled: false,
    status: { running: false },
  });
});

it.each([
  ["starts them itself", true, 0],
  ["doesn't", false, 1],
])(
  "starts an agent once when the background program %s",
  async (_, itself, restarts) => {
    const harbor = { pubkey: "a".repeat(64), name: "Harbor" };
    let running = false;
    const pc = computer({
      program: false,
      agents: [{ ...harbor, runtime: "claude", state: "inactive" }],
      answer: (method) => {
        if (method === "restart") running = true;
        return fresh({
          on: true,
          claude: { installed: true },
          signIn: signedIn(),
          // Started before it answers anything.
          agents: [{ ...harbor, running: itself || running }],
        });
      },
    });
    await pc.host.refresh();
    const flow = createTurnOn(undefined, { state: pc.state, wait });
    await flow.open();
    expect(flow.snapshot().step).toBe("done");
    expect(pc.methods().filter((method) => method === "restart")).toHaveLength(
      restarts,
    );
  },
);
