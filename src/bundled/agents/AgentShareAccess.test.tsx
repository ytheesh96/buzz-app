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
import { afterEach, expect, it, vi } from "vitest";
import type {
  Agent,
  AgentShareAccess,
  AgentShareAccessState,
} from "../../features/agents/service";
import type { RelaySession } from "../../features/relay/session";
import { AgentShareButton } from "./AgentShareAccess";

afterEach(cleanup);

const owner = "a".repeat(64);
const bea = "b".repeat(64);
const cai = "c".repeat(64);
const agent = {
  key: "d".repeat(64),
  pubkey: "d".repeat(64),
  name: "Giraffe",
  type: "test/hosted",
  owner,
  relay: "wss://relay.example",
  place: "here",
  config: {},
  skipped: {},
  timers: {},
} as unknown as Agent;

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
    [bea, { name: "Bea" }],
  ]);
  return {
    profiles: {
      snapshot: () => known,
      subscribe: () => () => {},
      ensure: vi.fn(async () => {}),
    },
    searchProfiles: vi.fn(async () => [kind0(cai, "Cai"), kind0(bea, "Bea")]),
  } as unknown as RelaySession;
}

function setup(state: AgentShareAccessState) {
  const share = {
    read: vi.fn(async () => state),
    write: vi.fn(async () => {}),
    saveNote: "Saving restarts the agent.",
  } satisfies AgentShareAccess;
  render(
    <AgentShareButton
      agent={agent}
      share={share}
      session={session()}
      viewer={owner}
      variant="subtle"
    />,
  );
  return share;
}

it("opens Share access with the owner, the people added and General access", async () => {
  const user = userEvent.setup();
  const share = setup({
    access: "people",
    people: [bea],
    notice: "This agent runs on the host.",
  });
  await user.click(screen.getByRole("button", { name: "Who can talk to it" }));
  const dialog = await screen.findByRole("dialog", {
    name: "Who can talk to it",
  });
  const list = await within(dialog).findByRole("list", {
    name: "People with access",
  });
  expect(within(list).getByText("Vee (you)")).toBeVisible();
  expect(within(list).getByText("Owner")).toBeVisible();
  expect(within(list).getByText("Bea")).toBeVisible();
  expect(within(dialog).getByText("Only people you add")).toBeVisible();
  expect(
    within(dialog).getByText("This agent runs on the host."),
  ).toBeVisible();
  expect(share.read).toHaveBeenCalledOnce();
  // Nothing changed: Done closes without saving.
  await user.click(within(dialog).getByRole("button", { name: "Done" }));
  expect(share.write).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("adds a person from search and removes another, then saves both", async () => {
  const user = userEvent.setup();
  const share = setup({ access: "people", people: [bea] });
  await user.click(screen.getByRole("button", { name: "Who can talk to it" }));
  const dialog = await screen.findByRole("dialog", {
    name: "Who can talk to it",
  });
  await within(dialog).findByRole("list", { name: "People with access" });
  await user.type(within(dialog).getByRole("searchbox"), "ca");
  // People already added are not offered again.
  await user.click(
    await within(dialog).findByRole("button", { name: "Add Cai" }),
  );
  expect(within(dialog).queryByRole("button", { name: "Add Bea" })).toBeNull();
  await user.click(
    within(dialog).getByRole("button", { name: "Actions for Bea" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Remove" }));
  expect(within(dialog).getByText("Saving restarts the agent.")).toBeVisible();
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  expect(share.write).toHaveBeenCalledExactlyOnceWith(agent, {
    access: "people",
    people: [cai],
  });
});

it("keeps the dialog open with the error when saving fails", async () => {
  const user = userEvent.setup();
  const share = setup({ access: "anyone", people: [] });
  share.write.mockRejectedValueOnce(new Error("buzz-host refused"));
  await user.click(screen.getByRole("button", { name: "Who can talk to it" }));
  const dialog = await screen.findByRole("dialog", {
    name: "Who can talk to it",
  });
  expect(
    await within(dialog).findByText("Anyone in the community"),
  ).toBeVisible();
  await user.type(within(dialog).getByRole("searchbox"), "ca");
  await user.click(
    await within(dialog).findByRole("button", { name: "Add Cai" }),
  );
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  expect(await within(dialog).findByRole("alert")).toHaveTextContent(
    "buzz-host refused",
  );
  expect(
    screen.getByRole("dialog", { name: "Who can talk to it" }),
  ).toBeVisible();
});
