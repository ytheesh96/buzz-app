// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { RemoteMachine } from "../../features/agents/remote-machines";
import type { RelaySession } from "../../features/relay/session";
import type { MachineSharing, MachineSharingState } from "./machine-services";
import { DEFAULT_LIMITS, MachineShareDialog } from "./MachineShareDialog";

afterEach(cleanup);

const owner = "a".repeat(64);
const anu = "b".repeat(64);
const cai = "c".repeat(64);
const machine = { id: "m1", name: "omarchy" } as unknown as RemoteMachine;

const kind0 = (pubkey: string, name: string) => ({
  id: `${pubkey.slice(0, 63)}0`,
  pubkey,
  kind: 0,
  created_at: 1,
  tags: [],
  content: JSON.stringify({ name }),
  sig: "",
});

function session() {
  const known = new Map([
    [owner, { name: "Vee" }],
    [anu, { name: "Anu" }],
  ]);
  return {
    profiles: {
      snapshot: () => known,
      subscribe: () => () => {},
      ensure: vi.fn(async () => {}),
    },
    searchProfiles: vi.fn(async () => [kind0(cai, "Cai")]),
  } as unknown as RelaySession;
}

const limits = {
  maxAgents: 2,
  maxConcurrency: 2,
  allowedRuntimes: [],
  allowSandboxDesktop: true,
};

function setup() {
  const state: MachineSharingState = {
    role: "admin",
    invitable: true,
    runtimes: [{ id: "claude", title: "Claude Code" }],
    people: [
      {
        id: "t1",
        pubkey: anu,
        label: "Anu",
        state: "pending",
        agentCount: 0,
        limits,
      },
    ],
  };
  const sharing = {
    read: vi.fn(async () => state),
    invite: vi.fn(async () => ({ id: "t2", sent: true })),
    createLink: vi.fn(async () => ({ inviteUrl: "https://h.example/#x" })),
    update: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  } satisfies MachineSharing;
  render(
    <MachineShareDialog
      machine={machine}
      sharing={sharing}
      session={session()}
      viewer={owner}
      onClose={() => {}}
    />,
  );
  return sharing;
}

it("lists the owner and pending invites by name, with no roles or host access to grant", async () => {
  setup();
  expect(await screen.findByText("Hasn't accepted yet")).toBeInTheDocument();
  expect(screen.getByText("Vee (you)")).toBeInTheDocument();
  // The list has no height of its own: it needs the fixed frame to show in.
  expect(screen.getByRole("dialog")).toHaveAttribute("data-height", "stable");
  expect(screen.queryByText(/admin/i)).not.toBeInTheDocument();
  expect(
    screen.queryByText(/remote desktop|runs on host/i),
  ).not.toBeInTheDocument();
});

it("invites a member with limits, recording who invited them", async () => {
  const user = userEvent.setup();
  const sharing = setup();
  await screen.findByText("Hasn't accepted yet");
  await user.type(
    screen.getByRole("searchbox", { name: "Search people" }),
    "Cai",
  );
  await user.click(await screen.findByRole("button", { name: "Add Cai" }));
  await user.click(screen.getByRole("button", { name: "Limits" }));
  const maxAgents = screen.getByRole("spinbutton", { name: "Max agents" });
  await user.tripleClick(maxAgents);
  await user.keyboard("3");
  expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Send invite" }));
  await waitFor(() =>
    expect(sharing.invite).toHaveBeenCalledWith(machine, {
      pubkey: cai,
      name: "Cai",
      invitedBy: owner,
      limits: expect.objectContaining({
        maxAgents: 3,
        allowSandboxDesktop: true,
      }),
    }),
  );
  expect(await screen.findByText(/Invite sent to Cai/)).toBeInTheDocument();
  expect(screen.getByRole("searchbox")).toHaveValue("");
});

it("changes a person's limits and removes them", async () => {
  const user = userEvent.setup();
  const sharing = setup();
  await screen.findByText("Hasn't accepted yet");
  await user.click(screen.getByRole("button", { name: "Actions for Anu" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Change limits" }),
  );
  await user.click(screen.getByRole("switch", { name: /Sandboxed desktop/ }));
  await user.click(screen.getByRole("button", { name: "Save limits" }));
  await waitFor(() =>
    expect(sharing.update).toHaveBeenCalledWith(
      machine,
      "t1",
      expect.objectContaining({ allowSandboxDesktop: false }),
    ),
  );
  await user.click(
    await screen.findByRole("button", { name: "Actions for Anu" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Remove" }));
  await waitFor(() =>
    expect(sharing.remove).toHaveBeenCalledWith(machine, "t1"),
  );
});

it("lists someone whose invite failed to send, and sends that same invite again", async () => {
  const user = userEvent.setup();
  const sharing = setup();
  await screen.findByText("Hasn't accepted yet");
  const sendAgain = vi.fn(async () => {});
  const state = await sharing.read();
  sharing.invite.mockImplementation(async () => {
    sharing.read.mockResolvedValue({
      ...state,
      people: [
        ...state.people,
        {
          id: "t2",
          pubkey: cai,
          label: "Cai",
          state: "pending",
          agentCount: 0,
          limits: DEFAULT_LIMITS,
        },
      ],
    });
    return {
      id: "t2",
      sent: false,
      inviteUrl: "https://h.example/#secret",
      dmError: "Sending it failed.",
      sendAgain,
    };
  });
  await user.type(
    screen.getByRole("searchbox", { name: "Search people" }),
    "Cai",
  );
  await user.click(await screen.findByRole("button", { name: "Add Cai" }));
  await user.click(screen.getByRole("button", { name: "Send invite" }));
  expect(await screen.findByText("Invite not sent")).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent(/^Sending it failed\.$/);
  await user.click(screen.getByRole("button", { name: "Actions for Cai" }));
  expect(
    await screen.findByRole("menuitem", { name: "Copy link" }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("menuitem", { name: "Send again" }));
  expect(await screen.findByText(/Invite sent to Cai/)).toBeInTheDocument();
  expect(screen.queryByText("Invite not sent")).not.toBeInTheDocument();
  expect(sendAgain).toHaveBeenCalledOnce();
  expect(sharing.invite).toHaveBeenCalledOnce();
});

it("lets a limit be cleared and typed", async () => {
  const user = userEvent.setup();
  const sharing = setup();
  await screen.findByText("Hasn't accepted yet");
  await user.click(screen.getByRole("button", { name: "Actions for Anu" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Change limits" }),
  );
  const agents = screen.getByRole("spinbutton", { name: "Max agents" });
  const chats = screen.getByRole("spinbutton", { name: "Max parallel chats" });
  await user.clear(agents);
  await user.type(agents, "5");
  await user.clear(chats);
  expect(chats).toHaveValue(null);
  await user.type(chats, "50");
  await user.tab();
  expect(chats).toHaveValue(8);
  await user.click(screen.getByRole("button", { name: "Save limits" }));
  await waitFor(() =>
    expect(sharing.update).toHaveBeenCalledWith(
      machine,
      expect.anything(),
      expect.objectContaining({ maxAgents: 5, maxConcurrency: 8 }),
    ),
  );
});
