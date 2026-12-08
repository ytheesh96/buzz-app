// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { McpList, McpServer } from "../../features/agents/mcp-servers";
import type { Agent } from "../../features/agents/service";
import {
  AgentMcpServers,
  type McpBackend,
  type McpCarry,
  type McpValue,
  toolsSummary,
} from "./AgentMcpServers";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: vi.fn(async (): Promise<unknown> => null),
}));
afterEach(cleanup);

const agent = {
  key: "h",
  pubkey: "ef".repeat(32),
  owner: "cd".repeat(32),
  name: "Hosted",
  type: "omarchy",
  relay: "wss://relay",
  place: "hosted",
  config: {},
} as unknown as Agent;

const SLOT = "0123456789abcdef";
const NO_FAILURES = {};
const github: McpServer = {
  name: "github",
  enabled: true,
  slot: SLOT,
  transport: "http",
  url: "https://api.example.com/mcp",
  headers: [],
};

function hosted(list: McpList, toolNames?: McpBackend["toolNames"]) {
  let current = list;
  const save = vi.fn(
    async (
      next: McpList,
      _values: readonly McpValue[],
      _carry?: readonly McpCarry[],
    ) => {
      current = next;
    },
  );
  const backend: McpBackend = {
    status: () => ({ ok: true, list: current }),
    failures: () => NO_FAILURES,
    subscribeFailures: () => () => {},
    valueNames: async () => [],
    save,
    where: "omarchy",
    carriesValues: true,
    ...(toolNames ? { toolNames } : {}),
  };
  return { backend, save };
}

async function edit(backend: McpBackend) {
  const user = userEvent.setup();
  render(
    <AgentMcpServers
      agent={agent}
      capability={{ transports: ["stdio", "http"], label: "buzz-host" }}
      restartAgent={async () => {}}
      backend={backend}
    />,
  );
  await user.click(
    await screen.findByRole("button", { name: "github actions" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
  return user;
}

async function chooseMode(
  user: ReturnType<typeof userEvent.setup>,
  label: string,
) {
  await user.click(screen.getByText("Tools"));
  await user.click(screen.getByRole("combobox", { name: "Which tools" }));
  await user.click(await screen.findByRole("option", { name: label }));
}

it("an edit keeps a server's tools, and its slot", async () => {
  const kept = { ...github, tools: { mode: "deny", names: ["delete_*"] } };
  const { backend, save } = hosted({
    servers: [kept as McpServer],
    enabledInherited: [],
  });
  const user = await edit(backend);
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(save.mock.calls[0]?.[0]).toEqual({
    servers: [kept],
    enabledInherited: [],
  });
});

it("picks an allow list from the backend's tool names and keeps the slot", async () => {
  const toolNames = vi.fn(async () => ["search", "get_issue", "delete_repo"]);
  const { backend, save } = hosted(
    { servers: [github], enabledInherited: [] },
    toolNames,
  );
  const user = await edit(backend);
  await chooseMode(user, "Only these tools");
  await user.click(await screen.findByRole("checkbox", { name: "search" }));
  await user.click(screen.getByRole("checkbox", { name: "get_issue" }));
  expect(toolNames).toHaveBeenCalledWith(github);
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  const [next, , carry] = save.mock.calls[0] ?? [];
  // Which tools it offers is no part of where its values go.
  expect(next?.servers[0]).toEqual({
    ...github,
    tools: { mode: "allow", names: ["search", "get_issue"] },
  });
  expect(carry).toEqual([]);
  expect(
    await screen.findByText("Tools: only search, get_issue"),
  ).toBeInTheDocument();
});

it("adds names as chips for a deny list where no names are known, and checks them", async () => {
  const { backend, save } = hosted({ servers: [github], enabledInherited: [] });
  const user = await edit(backend);
  await chooseMode(user, "All but these tools");
  expect(screen.getByText("Add the tools' names.")).toBeInTheDocument();
  // One control: no typed-names textarea.
  expect(screen.queryByLabelText("Tool names, one per line")).toBeNull();
  const field = screen.getByRole("textbox", { name: "Add tool" });
  await user.type(field, "bad name");
  expect(
    screen.getByText(/Use letters, numbers, \., :, \/, -, _, \* and \?/),
  ).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
  await user.clear(field);
  await user.type(field, "delete_*{Enter}drop");
  await user.click(screen.getByRole("button", { name: "Add" }));
  await user.type(field, "stray{Enter}");
  await user.click(screen.getByRole("button", { name: "Remove stray" }));
  expect(field).toHaveValue("");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(save.mock.calls[0]?.[0].servers[0]?.tools).toEqual({
    mode: "deny",
    names: ["delete_*", "drop"],
  });
});

it("shows saved names outside the known list as chips beside the checkboxes, and round-trips them", async () => {
  const kept = {
    ...github,
    tools: { mode: "allow", names: ["archive_*", "search", "gone_tool"] },
  };
  const { backend, save } = hosted(
    { servers: [kept as McpServer], enabledInherited: [] },
    async () => ["search", "get_issue"],
  );
  const user = await edit(backend);
  expect(await screen.findByRole("checkbox", { name: "search" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "get_issue" })).not.toBeChecked();
  // Known tools are never chips; the rest are.
  expect(screen.queryByRole("button", { name: "Remove search" })).toBeNull();
  expect(
    screen.getByRole("button", { name: "Remove archive_*" }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Remove gone_tool" }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("textbox", { name: "Add pattern" }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(save.mock.calls[0]?.[0].servers[0]).toEqual(kept);
});

it("says when the tools can't be listed, and back to all tools drops the field", async () => {
  const kept = { ...github, tools: { mode: "allow", names: ["search"] } };
  const { backend, save } = hosted(
    { servers: [kept as McpServer], enabledInherited: [] },
    async () => {
      throw new Error("401");
    },
  );
  const user = await edit(backend);
  // Open already: the server has a list.
  expect(
    await screen.findByText(
      "Couldn't list its tools (401). Add their names below.",
    ),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("combobox", { name: "Which tools" }));
  await user.click(await screen.findByRole("option", { name: "All tools" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(save.mock.calls[0]?.[0].servers[0]).toEqual(github);
});

it("summarizes a server's tools for its row", () => {
  expect(toolsSummary(github)).toBe("");
  expect(toolsSummary({ ...github, tools: { mode: "allow", names: [] } })).toBe(
    "Tools: none",
  );
  expect(
    toolsSummary({ ...github, tools: { mode: "deny", names: ["a", "b"] } }),
  ).toBe("Tools: all but a, b");
});
