// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { resetRemoteMachinesCache } from "../../features/agents/remote-machines";
import { addMachine, computer, fresh, KEY, PAGE, signedIn } from "./testing";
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

  flow.open();
  // Nothing is installed or started before the person says so.
  expect(flow.snapshot().step).toBe("ask");
  expect(methods()).toEqual([]);

  await flow.turnOn();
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

it("skips the question and the sign-in when Claude is there and signed in", async () => {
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
  flow.open();
  await flow.turnOn();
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
  flow.open();
  const run = flow.turnOn();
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
  expect(flow.snapshot().step).toBe("ask");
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
  const mini = addMachine("Mac mini");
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
  expect(flow.snapshot().step).toBe("ask");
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
