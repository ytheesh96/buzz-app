// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createLocalBuzzHostController,
  type LocalHostStatus,
  type LocalHostUpResult,
} from "../features/agents/local-buzz-host";
import { resetRemoteMachinesCache } from "../features/agents/remote-machines";
import { LocalBuzzHostSection } from "./LocalBuzzHostSection";

function makeStatus(
  overrides: {
    [K in keyof LocalHostStatus]?: LocalHostStatus[K] | undefined;
  } = {},
): LocalHostStatus {
  const status = {
    supported: true,
    target: "linux-x64",
    installKind: "portable",
    version: "0.1.0",
    running: true,
    healthy: true,
    guestPort: 8467,
    loopbackUrl: "ws://127.0.0.1:8467",
    url: "ws://127.0.0.1:8467",
    machineId: "machine-local-1",
    irohNodeId: "irohnode1234567890abcdef",
    tailscaleAvailable: true,
    tailscaleServeActive: false,
    hasUpToken: true,
    discovery: { enabled: true, relays: [], attested: true },
    agents: [],
    ...overrides,
  };
  // Drop overrides set to undefined, as the host omits absent fields.
  return Object.fromEntries(
    Object.entries(status).filter(([, value]) => value !== undefined),
  ) as LocalHostStatus;
}

const UP: LocalHostUpResult = {
  installKind: "portable",
  installed: true,
  version: "0.1.0",
  url: "ws://127.0.0.1:8467",
  loopbackUrl: "ws://127.0.0.1:8467",
  token: "bha_test",
};

const probeMachine = vi
  .fn()
  .mockResolvedValue({ machineId: "machine-local-1", role: "guest" });
const refreshMachine = vi.fn().mockResolvedValue(undefined);

beforeEach(() => {
  localStorage.clear();
  resetRemoteMachinesCache();
});

afterEach(() => {
  cleanup();
});

it("renders nothing outside the desktop app", () => {
  const { container } = render(
    <LocalBuzzHostSection
      controller={createLocalBuzzHostController({ isTauri: () => false })}
    />,
  );
  expect(container).toBeEmptyDOMElement();
});

it("is off by default, shows download progress when turned on, then the running controls", async () => {
  const user = userEvent.setup();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
  const status = vi
    .fn()
    .mockResolvedValue(
      makeStatus({ installKind: "none", running: false, version: undefined }),
    );
  let finishUp!: () => void;
  const up = vi.fn().mockImplementation(async ({ onProgress }) => {
    onProgress({ kind: "step", step: "downloading" });
    onProgress({
      kind: "download",
      downloadedBytes: 25_000_000,
      totalBytes: 50_000_000,
    });
    await new Promise<void>((resolve) => {
      finishUp = resolve;
    });
    status.mockResolvedValue(makeStatus());
    return UP;
  });
  const setTailscaleServe = vi.fn().mockResolvedValue(
    makeStatus({
      tailscaleServeActive: true,
      publicGuestUrl: "wss://box.example.ts.net/_buzz-host",
    }),
  );
  const pair = vi.fn().mockResolvedValue({
    url: "ws://127.0.0.1:8467",
    pairingUrl: "ws://127.0.0.1:8467#token=bha_test",
    deepLink: "buzz://pair?url=ws%3A%2F%2F127.0.0.1%3A8467#token=bha_test",
  });
  const controller = createLocalBuzzHostController({
    isTauri: () => true,
    status,
    up,
    setTailscaleServe,
    pair,
    probeMachine,
    refreshMachine,
  });

  render(<LocalBuzzHostSection controller={controller} />);
  const host = screen.getByRole("switch", { name: "Host on this computer" });
  expect(host).not.toBeChecked();
  await waitFor(() => expect(status).toHaveBeenCalled());
  expect(up).not.toHaveBeenCalled();
  expect(
    screen.getByText(/so agents keep running after Buzz closes/),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("switch", { name: "Reachable from other devices" }),
  ).toBeNull();

  await user.click(host);
  expect(
    await screen.findByText("Downloading buzz-host · 50% (25.0 MB of 50.0 MB)"),
  ).toBeInTheDocument();
  expect(host).toBeChecked();
  expect(host).toHaveAttribute("aria-disabled", "true");

  finishUp();
  expect(
    await screen.findByText(
      "Running · v0.1.0 · ws://127.0.0.1:8467 · attested",
    ),
  ).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
  expect(screen.getByText(/Iroh direct connection ready/)).toBeInTheDocument();
  expect(screen.getByText("Install from local folder")).toBeInTheDocument();

  await user.click(
    screen.getByRole("switch", { name: "Reachable from other devices" }),
  );
  await waitFor(() => expect(setTailscaleServe).toHaveBeenCalledWith(true));
  expect(
    await screen.findByText(/Tailscale Serve at wss:\/\/box\.example\.ts\.net/),
  ).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "Copy pairing link" }));
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(
      "ws://127.0.0.1:8467#token=bha_test",
    ),
  );
  expect(screen.getByText("Copied")).toBeInTheDocument();
});

it("shows a deploy.sh install read-only, without restart or pairing", async () => {
  const controller = createLocalBuzzHostController({
    isTauri: () => true,
    status: vi
      .fn()
      .mockResolvedValue(
        makeStatus({ installKind: "external", version: undefined }),
      ),
  });

  render(<LocalBuzzHostSection controller={controller} />);
  expect(
    await screen.findByText(
      "buzz-host deployed with deploy.sh is running here · Buzz connects to it but never restarts or stops it.",
    ),
  ).toBeInTheDocument();
  const reachable = screen.getByRole("switch", {
    name: "Reachable from other devices",
  });
  expect(reachable).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByText(/managed outside Buzz/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Restart" })).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Copy pairing link" }),
  ).toBeNull();
  expect(screen.queryByText("Install from local folder")).toBeNull();
});

it("shows a failed install with Retry", async () => {
  const user = userEvent.setup();
  const up = vi
    .fn()
    .mockRejectedValueOnce(new Error("No published buzz-host release"))
    .mockResolvedValueOnce(UP);
  const controller = createLocalBuzzHostController({
    isTauri: () => true,
    status: vi.fn().mockResolvedValue(makeStatus()),
    up,
    probeMachine,
    refreshMachine,
  });

  render(<LocalBuzzHostSection controller={controller} />);
  await controller.setEnabled(true);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "No published buzz-host release",
  );

  await user.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => {
    expect(up).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
