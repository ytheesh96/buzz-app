// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  noAvatarSources,
  stubAvatarBrowserApis,
} from "../../features/agents/avatar-testing";
stubAvatarBrowserApis();
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  Agent,
  Agents,
  RegisteredAgentType,
} from "../../features/agents/service";
import {
  activeMachineIdSnapshot,
  addRemoteMachine,
  machineForAgent,
  resetRemoteMachinesCache,
  SELF_HOSTED_TYPE_KEY,
} from "../../features/agents/remote-machines";
import { AgentCreateDialog } from "./AgentCreateDialog";

vi.mock("motion/react", async (actual) => ({
  ...(await actual<typeof import("motion/react")>()),
  useReducedMotion: () => true,
}));

const localHarness: RegisteredAgentType = {
  key: "buzz.claude-code/claude-code",
  pluginId: "buzz.claude-code",
  revision: "1",
  id: "claude-code",
  title: "Claude Code",
  description: "Local Claude Code harness",
  defaults: () => ({ config: { instructions: "" } }),
  adopt: (carry, saved) => ({
    ...(saved as object),
    instructions: carry.instructions ?? "",
  }),
  carry: (config) => ({
    instructions: (config as { instructions?: string })?.instructions ?? "",
  }),
  Create: () => null,
};

function makeSelfHostedType(mountedIds: string[]): RegisteredAgentType {
  return {
    key: SELF_HOSTED_TYPE_KEY,
    pluginId: "local.buzz-host",
    revision: "1",
    id: "omarchy",
    title: "Your machines",
    description: "Self-hosted buzz-host remote agent",
    defaults: () => ({ config: { runtime: "claude", instructions: "" } }),
    adopt: (carry, saved) => ({
      ...(saved as object),
      instructions: carry.instructions ?? "",
    }),
    carry: (config) => ({
      instructions: (config as { instructions?: string })?.instructions ?? "",
    }),
    remote: {
      provision: vi.fn(),
      activate: vi.fn(),
      profile: vi.fn(),
      instructions: { get: vi.fn(), set: vi.fn() },
      remove: vi.fn(),
    },
    CreateConfiguration: ({ config, harnessControl, onReadyChange }) => {
      const machineId =
        (config as { machineId?: string } | undefined)?.machineId ?? "";
      mountedIds.push(machineId);
      useEffect(() => {
        onReadyChange?.(true);
      }, [onReadyChange]);
      return (
        <>
          {harnessControl}
          <div data-testid="self-hosted-config">machine:{machineId}</div>
        </>
      );
    },
    Create: () => null,
  };
}

beforeEach(() => {
  localStorage.clear();
  resetRemoteMachinesCache();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetRemoteMachinesCache();
});

it("lets the user pick between This computer and configured remote machines and records the owning machine", async () => {
  const linux = addRemoteMachine({
    name: "Omarchy",
    url: "wss://omarchy.example.org:8447",
    platform: "linux",
    capabilities: { desktop: true },
  });
  const mac = addRemoteMachine({
    name: "Mac Mini",
    url: "wss://mac-mini.example.org/_buzz-host",
    platform: "darwin",
    capabilities: { desktop: false },
  });

  const mountedIds: string[] = [];
  const selfHosted = makeSelfHostedType(mountedIds);
  const createdAgent: Agent = {
    key: "agent-key-1",
    pubkey: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
    type: SELF_HOSTED_TYPE_KEY,
    name: "Mac Builder",
    config: {},
    place: "hosted",
    relay: "wss://relay.example.org",
  } as Agent;
  const onCreate = vi.fn(async () => createdAgent);
  const onCreated = vi.fn();
  const agents = {
    ...noAvatarSources,
    previewRetype: () => undefined,
    create: onCreate,
  } as unknown as Agents;

  const user = userEvent.setup();
  render(
    <AgentCreateDialog
      agents={agents}
      types={[localHarness, selfHosted]}
      onClose={() => {}}
      onCreated={onCreated}
      onCreate={onCreate}
    />,
  );

  const dialog = screen.getByRole("dialog", { name: "Create agent" });
  const runOn = () => within(dialog).getByRole("combobox", { name: "Runs on" });
  expect(runOn()).toHaveTextContent("This computer");

  await user.click(runOn());
  await user.click(await screen.findByRole("option", { name: /Mac Mini/ }));

  expect(runOn()).toHaveTextContent("Mac Mini");
  expect(activeMachineIdSnapshot()).toBe(mac.id);
  expect(within(dialog).getByTestId("self-hosted-config")).toHaveTextContent(
    `machine:${mac.id}`,
  );
  expect(
    within(dialog).getByText(
      "Answers while Mac Mini is on. It has its own files.",
    ),
  ).toBeVisible();

  // Switching to Linux machine updates config and active target cleanly.
  await user.click(runOn());
  await user.click(await screen.findByRole("option", { name: /Omarchy/ }));
  expect(activeMachineIdSnapshot()).toBe(linux.id);
  expect(within(dialog).getByTestId("self-hosted-config")).toHaveTextContent(
    `machine:${linux.id}`,
  );

  await user.type(within(dialog).getByLabelText("Name"), "Mac Builder");
  await user.click(
    within(dialog).getByRole("button", { name: "Create agent" }),
  );
  // Remote introduction step names the chosen machine.
  expect(await screen.findByText(/I work on Omarchy/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Let’s go" }));

  await waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdAgent));
  expect(onCreate).toHaveBeenCalledWith(
    expect.objectContaining({
      type: SELF_HOSTED_TYPE_KEY,
      name: "Mac Builder",
      config: expect.objectContaining({ machineId: linux.id }),
    }),
  );
  expect(machineForAgent(createdAgent.pubkey)?.id).toBe(linux.id);
});

it("asks for the harness first and keeps where it runs out of it", async () => {
  const machine = addRemoteMachine({
    name: "Omarchy",
    url: "wss://omarchy.example.org:8447",
    platform: "linux",
  });
  const other = {
    ...localHarness,
    key: "local/other",
    id: "x",
    title: "Other",
  };
  const codex = { ...localHarness, key: "buzz.codex/codex", title: "Codex" };
  const agents = {
    ...noAvatarSources,
    previewRetype: () => undefined,
  } as unknown as Agents;
  const user = userEvent.setup();
  render(
    <AgentCreateDialog
      agents={agents}
      types={[localHarness, other, codex, makeSelfHostedType([])]}
      onClose={() => {}}
      onCreated={() => {}}
      onCreate={vi.fn()}
    />,
  );
  const dialog = screen.getByRole("dialog", { name: "Create agent" });
  const ai = () => within(dialog).getByRole("combobox", { name: "Harness" });
  const names = () =>
    within(dialog)
      .getAllByRole("combobox")
      .map((box) => box.getAttribute("aria-label"));
  expect(names().slice(0, 2)).toEqual(["Harness", "Runs on"]);
  expect(ai()).toHaveTextContent("Claude");
  await user.click(ai());
  expect(await screen.findByRole("option", { name: /Other/ })).toBeVisible();
  // Nobody here uses Codex, and a machine is no harness.
  expect(
    screen.queryByRole("option", { name: /Codex|Your machines/ }),
  ).toBeNull();
  await user.keyboard("{Escape}");

  await user.click(within(dialog).getByRole("combobox", { name: "Runs on" }));
  await user.click(await screen.findByRole("option", { name: /Omarchy/ }));
  expect(within(dialog).getByTestId("self-hosted-config")).toHaveTextContent(
    `machine:${machine.id}`,
  );
  expect(ai()).toHaveTextContent("Claude");

  // A harness Buzz runs itself has one place.
  await user.click(ai());
  await user.click(await screen.findByRole("option", { name: /Other/ }));
  expect(
    within(dialog).queryByRole("combobox", { name: "Runs on" }),
  ).toBeNull();
  expect(
    within(dialog).getByText("This computer, only while Buzz is open."),
  ).toBeVisible();
});

it("hides Runs on and leaves the active machine alone without the Remote Agents plugin", () => {
  addRemoteMachine({
    name: "Mac Mini",
    url: "wss://mac-mini.example.org/_buzz-host",
    platform: "darwin",
  });
  const before = activeMachineIdSnapshot();
  const agents = {
    ...noAvatarSources,
    previewRetype: () => undefined,
  } as unknown as Agents;

  render(
    <AgentCreateDialog
      agents={agents}
      types={[localHarness]}
      onClose={() => {}}
      onCreated={() => {}}
      onCreate={vi.fn()}
    />,
  );

  const dialog = screen.getByRole("dialog", { name: "Create agent" });
  expect(
    within(dialog).queryByRole("combobox", { name: "Runs on" }),
  ).not.toBeInTheDocument();
  expect(within(dialog).queryByText("Mac Mini")).not.toBeInTheDocument();
  expect(activeMachineIdSnapshot()).toBe(before);
});

it("starts on the person's machine, not a remote account, when this computer has no harness", () => {
  const machine = addRemoteMachine({
    name: "Omarchy",
    url: "wss://omarchy.example.org:8447",
    platform: "linux",
  });
  const remoteAccount: RegisteredAgentType = {
    ...localHarness,
    key: "hosted/builderlab",
    id: "builderlab",
    title: "Builderlab",
    remote: {
      provision: vi.fn(),
      activate: vi.fn(),
      profile: vi.fn(),
      instructions: { get: vi.fn(), set: vi.fn() },
      remove: vi.fn(),
    },
  };
  const agents = {
    ...noAvatarSources,
    previewRetype: () => undefined,
  } as unknown as Agents;
  render(
    <AgentCreateDialog
      agents={agents}
      types={[remoteAccount, makeSelfHostedType([])]}
      onClose={() => {}}
      onCreated={() => {}}
      onCreate={vi.fn()}
    />,
  );
  const dialog = screen.getByRole("dialog", { name: "Create agent" });
  expect(within(dialog).getByTestId("self-hosted-config")).toHaveTextContent(
    `machine:${machine.id}`,
  );
});

it("scrolls a field reached by keyboard clear of the buttons below it", () => {
  const agents = {
    ...noAvatarSources,
    previewRetype: () => undefined,
  } as unknown as Agents;
  render(
    <AgentCreateDialog
      agents={agents}
      types={[localHarness]}
      onClose={() => {}}
      onCreated={() => {}}
      onCreate={vi.fn()}
    />,
  );
  const dialog = screen.getByRole("dialog", { name: "Create agent" });
  const popup = dialog.closest<HTMLElement>(".buzz-dialog");
  const buttons = popup?.querySelector<HTMLElement>(".buzz-dialog-actions");
  if (!popup || !buttons) throw new Error("no dialog");
  const field = within(dialog).getByRole("textbox", { name: "Name" });
  field.getBoundingClientRect = () => new DOMRect(0, 775, 400, 114);
  buttons.getBoundingClientRect = () => new DOMRect(0, 735, 400, 60);
  popup.scrollTop = 0;
  act(() => field.focus());
  expect(popup.scrollTop).toBe(154);
});
