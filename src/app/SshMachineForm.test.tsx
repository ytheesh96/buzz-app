// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const deps = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  addRemoteMachine: vi.fn(),
  updateRemoteMachine: vi.fn(),
  refreshRemoteMachine: vi.fn(),
  sshConfigHosts: vi.fn(),
  setupSshMachine: vi.fn(),
  openSshTunnel: vi.fn(),
  attestRemoteMachineDiscovery: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: deps.isTauri,
  invoke: vi.fn(),
}));

vi.mock("../features/agents/remote-machines", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../features/agents/remote-machines")>();
  return {
    ...actual,
    addRemoteMachine: deps.addRemoteMachine,
    updateRemoteMachine: deps.updateRemoteMachine,
    refreshRemoteMachine: deps.refreshRemoteMachine,
  };
});

vi.mock("../features/agents/ssh-machines", () => ({
  sshConfigHosts: deps.sshConfigHosts,
  setupSshMachine: deps.setupSshMachine,
  openSshTunnel: deps.openSshTunnel,
}));

vi.mock("../features/agents/remote-machine-discovery", () => ({
  attestRemoteMachineDiscovery: deps.attestRemoteMachineDiscovery,
}));

import { SshMachineForm } from "./SshMachineForm";

const savedMachine = {
  id: "m-ssh",
  name: "Mac Mini",
  url: "wss://box.example.org/_buzz-host",
  token: "bha_admin",
  routes: [{ type: "wss" as const, url: "wss://box.example.org/_buzz-host" }],
  source: "manual" as const,
};
const machinePubkey = "ab".repeat(32);

beforeEach(() => {
  vi.clearAllMocks();
  deps.isTauri.mockReturnValue(true);
  deps.sshConfigHosts.mockResolvedValue([]);
  deps.setupSshMachine.mockResolvedValue({
    version: "1.2.3",
    url: savedMachine.url,
    token: savedMachine.token,
    previousVersion: null,
    installed: true,
    platform: "darwin",
    tunnelPort: null,
  });
  deps.addRemoteMachine.mockReturnValue(savedMachine);
  deps.refreshRemoteMachine.mockResolvedValue({
    role: "admin",
    machinePubkey,
    agents: [],
  });
});

afterEach(() => cleanup());

it("auto-attests an admin machine after explicit SSH setup and save", async () => {
  const user = userEvent.setup();
  const onSaved = vi.fn();
  render(<SshMachineForm onCancel={vi.fn()} onSaved={onSaved} />);

  await user.type(
    screen.getByRole("combobox", { name: "SSH host" }),
    "admin@box.example.org",
  );
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: "Set up and save" }));

  expect(
    await screen.findByText(/buzz-host 1\.2\.3 was installed on Mac Mini/),
  ).toBeVisible();
  expect(deps.setupSshMachine).toHaveBeenCalledWith(
    "admin@box.example.org",
    "",
    expect.any(Function),
  );
  expect(deps.refreshRemoteMachine).toHaveBeenCalledWith(savedMachine.id);
  await waitFor(() => {
    expect(deps.attestRemoteMachineDiscovery).toHaveBeenCalledWith({
      machine: savedMachine,
      machinePubkey,
    });
  });
  expect(onSaved).not.toHaveBeenCalled();
});

it("shows the release install step when buzz-host is missing on the machine", async () => {
  const user = userEvent.setup();
  let finish: (() => void) | undefined;
  deps.setupSshMachine.mockImplementation(
    async (
      _target: string,
      _releaseDir: string,
      onProgress: (event: unknown) => void,
    ) => {
      onProgress({ kind: "step", step: "connect" });
      onProgress({ kind: "step", step: "release" });
      onProgress({
        kind: "log",
        line: "buzz-host setup: install.sh matches SHA256SUMS",
      });
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return {
        version: "0.1.1",
        url: savedMachine.url,
        token: savedMachine.token,
        previousVersion: null,
        installed: true,
        platform: "linux",
        tunnelPort: null,
      };
    },
  );
  render(<SshMachineForm onCancel={vi.fn()} onSaved={vi.fn()} />);

  await user.type(screen.getByRole("combobox", { name: "SSH host" }), "box");
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: "Set up and save" }));

  expect(
    await screen.findByText("Download, check and install the latest buzz-host"),
  ).toBeVisible();
  expect(
    screen.getByText("buzz-host setup: install.sh matches SHA256SUMS"),
  ).toBeVisible();
  expect(screen.queryByText("Start buzz-host")).toBeNull();
  finish?.();
  expect(
    await screen.findByText(/buzz-host 0\.1\.1 was installed on Mac Mini/),
  ).toBeVisible();
});
