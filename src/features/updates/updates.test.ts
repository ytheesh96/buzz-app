import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  BACKGROUND_UPDATE_CHECK_INTERVAL_MS,
  createUpdates,
  MOVE_TO_APPLICATIONS,
  UPDATE_DOWNLOAD_TIMEOUT_MS,
  type UpdateHandle,
  type UpdatePlatform,
  type Updates,
} from "./updates";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function handle(version = "1.2.3", isOlder = false) {
  const download = deferred();
  const install = deferred();
  const update: UpdateHandle & {
    download: ReturnType<typeof vi.fn>;
    install: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  } = {
    version,
    isOlder,
    download: vi.fn(() => download.promise),
    install: vi.fn(() => install.promise),
    close: vi.fn(async () => {}),
  };
  return { update, download, install };
}

type CheckResult = Awaited<ReturnType<UpdatePlatform["check"]>>;
let checks: ReturnType<typeof deferred<CheckResult>>[];
let platform: UpdatePlatform & {
  check: ReturnType<typeof vi.fn>;
  relaunch: ReturnType<typeof vi.fn>;
};
let updates: Updates | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  checks = [];
  platform = {
    desktop: true,
    check: vi.fn(() => {
      const check = deferred<CheckResult>();
      checks.push(check);
      return check.promise;
    }),
    relaunch: vi.fn(async () => {}),
  };
});

afterEach(() => {
  updates?.dispose();
  updates = undefined;
  vi.useRealTimers();
});

const start = () => {
  updates = createUpdates(platform);
  return updates;
};
const state = () => updates?.snapshot().state;
/** The native check starts after the previous handle is released. */
async function check(index: number) {
  // Flush microtasks only: fake-timer vi.waitFor would also advance the clock.
  for (let i = 0; i < 10 && !checks[index]; i++) await Promise.resolve();
  const pending = checks[index];
  if (!pending) throw new Error(`Update check ${index} did not start`);
  return pending;
}

it("shows a replacement for a ready update and installs only after a fresh click", async () => {
  const updates = start();
  expect(state()).toBe("idle");
  const { update, download } = handle();
  (await check(0)).resolve(update);
  await vi.waitFor(() => expect(state()).toBe("downloading"));
  // The native download carries its own deadline; the check's does not apply.
  expect(update.download).toHaveBeenCalledWith(undefined, {
    timeout: UPDATE_DOWNLOAD_TIMEOUT_MS,
  });
  download.resolve();
  await vi.waitFor(() => expect(state()).toBe("ready"));

  // A newer release shipped while the ready one waited for a restart.
  const shown = updates.snapshot();
  const installing = updates.installAndRelaunch(shown);
  expect(state()).toBe("installing");
  await updates.installAndRelaunch(shown);
  const newer = handle("1.2.4");
  (await check(1)).resolve(newer.update);
  await vi.waitFor(() =>
    expect(updates.snapshot()).toEqual({
      state: "installing",
      version: "1.2.4",
      isOlder: false,
      step: "downloading",
    }),
  );
  newer.download.resolve();
  newer.install.resolve();
  await installing;
  expect(update.close).toHaveBeenCalledOnce();
  expect(update.install).not.toHaveBeenCalled();
  expect(updates.snapshot()).toEqual({
    state: "ready",
    version: "1.2.4",
    isOlder: false,
  });
  await updates.installAndRelaunch(shown);
  expect(newer.update.install).not.toHaveBeenCalled();
  expect(platform.relaunch).not.toHaveBeenCalled();

  const same = handle("1.2.4");
  platform.check.mockResolvedValueOnce(same.update);
  await updates.installAndRelaunch(updates.snapshot());
  expect(same.update.download).not.toHaveBeenCalled();
  expect(same.update.close).toHaveBeenCalledOnce();
  expect(newer.update.install).toHaveBeenCalledOnce();
  expect(platform.relaunch).toHaveBeenCalledOnce();
});

it.each(["check failed", "stale feed", "download failed"])(
  "installs the displayed release when refresh has %s",
  async (result) => {
    const updates = start();
    const { update, download, install } = handle();
    (await check(0)).resolve(update);
    download.resolve();
    await vi.waitFor(() => expect(state()).toBe("ready"));
    const replacement = handle(
      result === "stale feed" ? "1.2.3-beta.4" : "1.2.4",
    );
    if (result === "check failed") {
      platform.check.mockRejectedValueOnce(new Error("network down"));
    } else {
      platform.check.mockResolvedValueOnce(replacement.update);
      replacement.update.download.mockRejectedValueOnce(
        new Error("download interrupted"),
      );
    }
    install.resolve();
    await updates.installAndRelaunch(updates.snapshot());
    if (result !== "download failed")
      expect(replacement.update.download).not.toHaveBeenCalled();
    if (result !== "check failed")
      expect(replacement.update.close).toHaveBeenCalledOnce();
    expect(update.install).toHaveBeenCalledOnce();
    expect(platform.relaunch).toHaveBeenCalledOnce();
  },
);

it("reports a refused restart and stays running", async () => {
  platform.relaunch.mockRejectedValueOnce(
    "Agent shutdown incomplete; restart Buzz to finish the update: busy",
  );
  const updates = start();
  const { update, download, install } = handle();
  (await check(0)).resolve(update);
  download.resolve();
  await vi.waitFor(() => expect(state()).toBe("ready"));
  platform.check.mockResolvedValueOnce(null);
  install.resolve();
  await updates.installAndRelaunch(updates.snapshot());
  expect(updates.snapshot()).toEqual({
    state: "error",
    message:
      "Agent shutdown incomplete; restart Buzz to finish the update: busy",
  });
});

it("keeps quiet background results out of status but reports manual ones", async () => {
  const updates = start();
  const background = await check(0);
  background.resolve(null);
  await vi.advanceTimersByTimeAsync(0);
  expect(state()).toBe("idle");

  const manual = updates.checkForUpdate();
  (await check(1)).resolve(null);
  await manual;
  expect(state()).toBe("up-to-date");

  const failing = updates.checkForUpdate();
  (await check(2)).reject(new Error("network down"));
  await failing;
  expect(updates.snapshot()).toEqual({
    state: "error",
    message: "network down",
  });
});

it("shares a fixed-feed background result with a manual check", async () => {
  const updates = start();
  const background = await check(0);
  void updates.checkForUpdate();
  expect(state()).toBe("checking");
  background.resolve(null);
  await vi.waitFor(() => expect(state()).toBe("up-to-date"));
  expect(platform.check).toHaveBeenCalledOnce();
});

it("keeps a downloading or ready update when a manual check is requested", async () => {
  const updates = start();
  const { update, download } = handle();
  (await check(0)).resolve(update);
  await vi.waitFor(() => expect(state()).toBe("downloading"));
  await updates.checkForUpdate();
  expect(state()).toBe("downloading");
  download.resolve();
  await vi.waitFor(() => expect(state()).toBe("ready"));
  await updates.checkForUpdate();
  expect(state()).toBe("ready");
  expect(platform.check).toHaveBeenCalledOnce();
  expect(update.download).toHaveBeenCalledOnce();
  expect(update.close).not.toHaveBeenCalled();
});

it("reports builds without the native updater as unavailable", async () => {
  const updates = start();
  (await check(0)).reject("plugin updater not found");
  await vi.advanceTimersByTimeAsync(0);
  expect(state()).toBe("idle");
  const manual = updates.checkForUpdate();
  (await check(1)).reject(new Error("plugin updater not found"));
  await manual;
  expect(state()).toBe("unavailable");
});

it("does not reach the native updater outside the desktop app", async () => {
  platform.desktop = false;
  const updates = start();
  await updates.checkForUpdate();
  expect(state()).toBe("unavailable");
  expect(platform.check).not.toHaveBeenCalled();
});

it("repeats background checks on the interval unless an update is in progress", async () => {
  start();
  (await check(0)).resolve(null);
  await vi.advanceTimersByTimeAsync(BACKGROUND_UPDATE_CHECK_INTERVAL_MS - 1);
  expect(platform.check).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(platform.check).toHaveBeenCalledTimes(2);

  const { update, download } = handle();
  (await check(1)).resolve(update);
  download.resolve();
  await vi.waitFor(() => expect(state()).toBe("ready"));
  await vi.advanceTimersByTimeAsync(BACKGROUND_UPDATE_CHECK_INTERVAL_MS);
  expect(platform.check).toHaveBeenCalledTimes(2);
  expect(update.close).not.toHaveBeenCalled();
});

it("reports download and install failures and retires a retry when the channel changes", async () => {
  platform.channels = async () => channels;
  const updater = createUpdates(platform, channelStorage().host);
  updates = updater;
  const first = handle();
  const closing = deferred();
  first.update.close.mockImplementation(() => closing.promise);
  (await check(0)).resolve(first.update);
  await vi.waitFor(() => expect(state()).toBe("downloading"));
  first.download.reject(new Error("download interrupted"));
  await vi.waitFor(() =>
    expect(updater.snapshot()).toEqual({
      state: "error",
      message: "download interrupted",
    }),
  );

  const second = handle("1.2.4");
  platform.check.mockResolvedValueOnce(second.update);
  const retiredRetry = updater.checkForUpdate();
  try {
    expect(first.update.close).toHaveBeenCalledOnce();
    updater.selectChannel("beta");
  } finally {
    closing.resolve();
    await retiredRetry;
  }
  expect(state()).toBe("idle");
  expect(platform.check).toHaveBeenCalledOnce();

  await updater.checkForUpdate();
  expect(platform.check).toHaveBeenLastCalledWith("beta", true);
  second.download.resolve();
  await vi.waitFor(() => expect(state()).toBe("ready"));

  platform.check.mockResolvedValueOnce(null);
  const installing = updater.installAndRelaunch(updater.snapshot());
  second.install.reject(new Error("signature mismatch"));
  await installing;
  expect(updater.snapshot()).toEqual({
    state: "error",
    message: "signature mismatch",
  });
  expect(platform.relaunch).not.toHaveBeenCalled();

  // A failed install keeps the handle; errors do not block the next background check.
  await vi.advanceTimersByTimeAsync(BACKGROUND_UPDATE_CHECK_INTERVAL_MS);
  expect(platform.check).toHaveBeenCalledTimes(4);
  expect(second.update.close).toHaveBeenCalledOnce();
});

it.each([
  ["MacIntel", MOVE_TO_APPLICATIONS],
  ["Linux x86_64", "Read-only file system (os error 30)"],
])(
  "reports a read-only install location on %s",
  async (platformName, message) => {
    vi.stubGlobal("navigator", { platform: platformName });
    try {
      const updates = start();
      const { update, download, install } = handle();
      (await check(0)).resolve(update);
      download.resolve();
      await vi.waitFor(() => expect(state()).toBe("ready"));

      platform.check.mockResolvedValueOnce(null);
      const installing = updates.installAndRelaunch(updates.snapshot());
      install.reject("Read-only file system (os error 30)");
      await installing;
      expect(updates.snapshot()).toEqual({ state: "error", message });
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("stops background checks on dispose without closing an in-flight download", async () => {
  const updates = start();
  const { update } = handle();
  (await check(0)).resolve(update);
  await vi.waitFor(() => expect(state()).toBe("downloading"));
  updates.dispose();
  // An in-flight download keeps its handle until it settles.
  expect(update.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(BACKGROUND_UPDATE_CHECK_INTERVAL_MS);
  expect(platform.check).toHaveBeenCalledOnce();
});

const channels = {
  default: "stable",
  channels: [
    { id: "stable", label: "Stable" },
    { id: "beta", label: "Beta" },
  ],
};

function channelStorage(saved: string | null = null) {
  const storage = {
    getItem: vi.fn(() => saved),
    setItem: vi.fn((_key: string, value: string) => {
      saved = value;
    }),
  };
  return { storage, host: { localStorage: storage } as unknown as Window };
}

it("saves the channel, discards a ready update, and restores the choice on restart", async () => {
  const { host } = channelStorage();
  platform.channels = async () => channels;
  updates = createUpdates(platform, host);
  const first = handle();
  (await check(0)).resolve(first.update);
  first.download.resolve();
  await vi.waitFor(() => expect(state()).toBe("ready"));
  expect(platform.check).toHaveBeenLastCalledWith("stable", false);

  updates.selectChannel("beta");
  expect(state()).toBe("idle");
  expect(first.update.close).toHaveBeenCalledOnce();
  await updates.installAndRelaunch(updates.snapshot());
  expect(first.update.install).not.toHaveBeenCalled();
  expect(platform.relaunch).not.toHaveBeenCalled();
  expect(platform.check).toHaveBeenCalledOnce();

  const manual = updates.checkForUpdate();
  (await check(1)).resolve({ blocked: true, version: "0.9.0" });
  await manual;
  expect(updates.snapshot()).toEqual({ state: "blocked", version: "0.9.0" });
  await updates.installAndRelaunch(updates.snapshot());
  expect(first.update.install).not.toHaveBeenCalled();
  expect(platform.relaunch).not.toHaveBeenCalled();

  updates.dispose();
  updates = createUpdates(platform, host);
  const next = await check(2);
  expect(platform.check).toHaveBeenLastCalledWith("beta", false);
  next.resolve(null);
  await vi.advanceTimersByTimeAsync(0);
});

it.each(["found", "failed", "blocked"])(
  "retires a %s check from the old channel and honors a new manual check",
  async (result) => {
    platform.channels = async () => channels;
    updates = createUpdates(platform, channelStorage("beta").host);
    const old = await check(0);
    updates.selectChannel("stable");
    await updates.checkForUpdate();
    const stale = handle();
    if (result === "found") old.resolve(stale.update);
    else if (result === "blocked")
      old.resolve({ blocked: true, version: "0.9.0" });
    else old.reject(new Error("Old feed is offline"));
    const current = await check(1);
    expect(platform.check).toHaveBeenLastCalledWith("stable", true);
    expect(stale.update.download).not.toHaveBeenCalled();
    if (result === "found") expect(stale.update.close).toHaveBeenCalledOnce();
    const { update, download } = handle("1.0.0", true);
    current.resolve(update);
    await vi.waitFor(() => expect(state()).toBe("downloading"));
    await updates.installAndRelaunch(updates.snapshot());
    download.resolve();
    await vi.waitFor(() =>
      expect(updates?.snapshot()).toEqual({
        state: "ready",
        version: "1.0.0",
        isOlder: true,
      }),
    );
    expect(update.install).not.toHaveBeenCalled();
  },
);

it("checks the same selected feed again with manual eligibility after a background check", async () => {
  platform.channels = async () => channels;
  updates = createUpdates(platform, channelStorage().host);
  const background = await check(0);
  expect(platform.check).toHaveBeenLastCalledWith("stable", false);
  await updates.checkForUpdate();
  background.resolve(null);
  const manual = await check(1);
  expect(platform.check).toHaveBeenLastCalledWith("stable", true);
  manual.resolve(null);
  await vi.waitFor(() => expect(state()).toBe("up-to-date"));
});

it("keeps the channel fixed while downloading or installing", async () => {
  const { host, storage } = channelStorage();
  platform.channels = async () => channels;
  updates = createUpdates(platform, host);
  const pending = handle();
  try {
    (await check(0)).resolve(pending.update);
    await vi.waitFor(() => expect(state()).toBe("downloading"));
    updates.selectChannel("beta");
    expect(updates.channelSnapshot().selected).toBe("stable");
    expect(storage.setItem).not.toHaveBeenCalled();
    pending.download.resolve();
    await vi.waitFor(() => expect(state()).toBe("ready"));
    const install = updates.installAndRelaunch(updates.snapshot());
    updates.selectChannel("beta");
    expect(updates.channelSnapshot().selected).toBe("stable");
    expect(storage.setItem).not.toHaveBeenCalled();
    (await check(1)).resolve(null);
    pending.install.resolve();
    await install;
  } finally {
    pending.download.resolve();
    pending.install.resolve();
  }
});

it("keeps the active channel and ready update on a failed save, then retries", async () => {
  const { host, storage } = channelStorage();
  platform.channels = async () => channels;
  updates = createUpdates(platform, host);
  const ready = handle();
  (await check(0)).resolve(ready.update);
  ready.download.resolve();
  await vi.waitFor(() => expect(state()).toBe("ready"));
  storage.setItem.mockImplementationOnce(() => {
    throw new Error("Disk full");
  });
  updates.selectChannel("beta");
  expect(updates.channelSnapshot()).toMatchObject({
    selected: "stable",
    error: expect.any(String),
  });
  expect(state()).toBe("ready");
  expect(ready.update.close).not.toHaveBeenCalled();
  updates.selectChannel("beta");
  expect(updates.channelSnapshot()).toMatchObject({
    selected: "beta",
    error: null,
  });
  expect(ready.update.close).toHaveBeenCalledOnce();
});

it.each(["removed", "unreadable"])(
  "pauses checks for a %s saved channel until the user chooses one",
  async (problem) => {
    const { host, storage } = channelStorage("retired");
    if (problem === "unreadable")
      storage.getItem.mockImplementation(() => {
        throw new Error("Storage unavailable");
      });
    platform.channels = async () => channels;
    updates = createUpdates(platform, host);
    await vi.waitFor(() =>
      expect(updates?.channelSnapshot().error).toBeTruthy(),
    );
    expect(updates.channelSnapshot().selected).toBe("");
    expect(platform.check).not.toHaveBeenCalled();
    updates.selectChannel("beta");
    const manual = updates.checkForUpdate();
    (await check(0)).resolve(null);
    await manual;
    expect(platform.check).toHaveBeenLastCalledWith("beta", true);
    expect(updates.channelSnapshot().error).toBeNull();
  },
);

it("keeps fixed-feed builds independent of a saved channel", async () => {
  const { host, storage } = channelStorage("beta");
  platform.channels = async () => null;
  updates = createUpdates(platform, host);
  (await check(0)).resolve(null);
  await vi.advanceTimersByTimeAsync(0);
  expect(platform.check).toHaveBeenLastCalledWith(undefined);
  expect(storage.getItem).not.toHaveBeenCalled();
  expect(updates.channelSnapshot().channels).toEqual([]);
});

it("does not let a late old-handle close failure replace the new channel's result", async () => {
  platform.channels = async () => channels;
  updates = createUpdates(platform, channelStorage().host);
  const ready = handle();
  const closing = deferred();
  ready.update.close.mockImplementation(() => closing.promise);
  (await check(0)).resolve(ready.update);
  ready.download.resolve();
  await vi.waitFor(() => expect(state()).toBe("ready"));
  updates.selectChannel("beta");
  const manual = updates.checkForUpdate();
  (await check(1)).resolve(null);
  await manual;
  closing.reject(new Error("Resource already closed"));
  await closing.promise.catch(() => {});
  expect(state()).toBe("up-to-date");
});
