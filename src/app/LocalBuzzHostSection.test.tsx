// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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
  const turnOn = screen.getByRole("button", {
    name: "Turn on agents on this computer",
  });
  await waitFor(() => expect(status).toHaveBeenCalled());
  expect(up).not.toHaveBeenCalled();
  expect(
    screen.getByText(/keep your agents answering after Buzz closes/),
  ).toBeInTheDocument();
  expect(screen.queryByText("Reachable from your other devices")).toBeNull();

  await user.click(turnOn);
  // Installing a background service asks first.
  expect(up).not.toHaveBeenCalled();
  await user.click(
    within(
      screen.getByRole("alertdialog", {
        name: "Run agents on this computer?",
      }),
    ).getByRole("button", { name: "Turn on" }),
  );
  expect(
    await screen.findByText("Downloading · 50% (25.0 MB of 50.0 MB)"),
  ).toBeInTheDocument();
  const turnOff = screen.getByRole("button", {
    name: "Turn off agents on this computer",
  });
  expect(turnOff).toBeDisabled();

  finishUp();
  expect(
    await screen.findByText("Running. Keeps your agents answering."),
  ).toBeInTheDocument();
  // Turning it off stops every agent here, so it asks too.
  await user.click(turnOff);
  await user.click(
    within(
      screen.getByRole("alertdialog", {
        name: "Stop running agents on this computer?",
      }),
    ).getByRole("button", { name: "Cancel" }),
  );
  expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
  expect(screen.getByText(/Over a private link/)).toBeInTheDocument();
  expect(screen.getByText("Install from local folder")).toBeInTheDocument();

  // Tailscale is an optional extra, inside Connection details.
  await user.click(screen.getByRole("button", { name: "Connection details" }));
  await user.click(
    screen.getByRole("switch", {
      name: "Also publish on your Tailscale network",
    }),
  );
  await waitFor(() => expect(setTailscaleServe).toHaveBeenCalledWith(true));
  expect(
    await screen.findByText("On · wss://box.example.ts.net/_buzz-host"),
  ).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "Copy pairing link" }));
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(
      "ws://127.0.0.1:8467#token=bha_test",
    ),
  );
  expect(screen.getByText("Copied")).toBeInTheDocument();
});

it("shows a deploy.sh install read-only, reachable, with its source commit", async () => {
  const user = userEvent.setup();
  const controller = createLocalBuzzHostController({
    isTauri: () => true,
    status: vi.fn().mockResolvedValue(
      makeStatus({
        installKind: "external",
        version: undefined,
        sourceRevision: "a62d5dd",
        publicGuestUrl: "wss://box.example.ts.net/_buzz-host",
        tailscaleServeActive: true,
      }),
    ),
  });

  render(<LocalBuzzHostSection controller={controller} />);
  expect(
    await screen.findByText(
      "Running · from source (a62d5dd) · Set up outside Buzz, so Buzz doesn't start or stop it.",
    ),
  ).toBeInTheDocument();
  expect(screen.getByText(/Over a private link/)).toBeInTheDocument();
  expect(screen.getByText("Ready")).toBeInTheDocument();
  // A running deploy.sh host shows its state, not this profile's switch.
  expect(
    screen.queryByRole("button", { name: /agents on this computer/ }),
  ).toBeNull();
  expect(screen.getByText("Running")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Restart" })).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Copy pairing link" }),
  ).toBeNull();
  expect(screen.queryByText("Install from local folder")).toBeNull();

  // Tailscale Serve is shown as a status line, not a dead switch.
  await user.click(screen.getByRole("button", { name: "Connection details" }));
  expect(
    screen.queryByRole("switch", {
      name: "Also publish on your Tailscale network",
    }),
  ).toBeNull();
  expect(
    screen.getByText(
      "wss://box.example.ts.net/_buzz-host · set up outside Buzz",
    ),
  ).toBeInTheDocument();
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
