// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { McpList } from "../../features/agents/mcp-servers";
import type { Agent } from "../../features/agents/service";
import {
  AgentMcpServers,
  type McpBackend,
  type McpValue,
} from "./AgentMcpServers";

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(async (): Promise<unknown> => null),
}));
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: tauri.invoke,
}));
afterEach(() => {
  cleanup();
  tauri.invoke.mockReset();
});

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
const github: McpList["servers"][number] = {
  name: "github",
  enabled: true,
  slot: SLOT,
  transport: "http",
  url: "https://api.example.com/mcp",
  headers: ["Authorization"],
};

/** A backend that keeps the list where the agent runs and never returns values. */
function hosted(list: McpList, failures: Record<string, string> = {}) {
  let current = list;
  const save = vi.fn(async (next: McpList, _values: readonly McpValue[]) => {
    current = next;
  });
  const backend: McpBackend = {
    status: () => ({ ok: true, list: current }),
    failures: () => failures,
    subscribeFailures: () => () => {},
    valueNames: async () => [
      "BUZZMCP_0123456789ABCDEF_417574686F72697A6174696F6E",
    ],
    save,
    where: "omarchy",
    appliesNextSession: true,
  };
  return { backend, save };
}

function show(backend: McpBackend) {
  return render(
    <AgentMcpServers
      agent={agent}
      capability={{ transports: ["stdio", "http"], label: "buzz-host" }}
      restartAgent={async () => {}}
      backend={backend}
    />,
  );
}

it("draws the backend's list, failures and where its values stay", async () => {
  const { backend } = hosted(
    { servers: [github], enabledInherited: [] },
    { github: "401 Unauthorized" },
  );
  show(backend);
  expect(await screen.findByText("github")).toBeInTheDocument();
  expect(
    screen.getByText("Failed to start: 401 Unauthorized"),
  ).toBeInTheDocument();
  expect(
    screen.getByText("Servers this agent starts with. Values stay on omarchy."),
  ).toBeInTheDocument();
  expect(await screen.findByText("Saved")).toBeInTheDocument();
  // Nothing reads or writes this device's credential store.
  expect(tauri.invoke).not.toHaveBeenCalled();
});

it("saves through the backend, values and all, then offers a restart", async () => {
  const user = userEvent.setup();
  const { backend, save } = hosted({ servers: [], enabledInherited: [] });
  show(backend);
  await user.click(await screen.findByRole("button", { name: "Add server" }));
  await user.type(screen.getByLabelText("Server name"), "linear");
  await user.type(screen.getByLabelText("Command"), "npx -y linear-mcp");
  await user.type(
    screen.getByLabelText("Environment variable names, one per line"),
    "LINEAR_KEY",
  );
  await user.type(screen.getByLabelText("Value of LINEAR_KEY"), "lin_secret");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  const [next, values] = save.mock.calls[0] as unknown as [
    McpList,
    { name: string; value: string }[],
  ];
  const server = next.servers[0];
  expect(server).toMatchObject({
    name: "linear",
    command: "npx",
    args: ["-y", "linear-mcp"],
    env: ["LINEAR_KEY"],
  });
  expect(values).toEqual([
    {
      name: `BUZZMCP_${server?.slot.toUpperCase()}_4C494E4541525F4B4559`,
      value: "lin_secret",
    },
  ]);
  expect(
    await screen.findByText(
      "Changes reach this agent's next session. Restart the agent to apply them now.",
    ),
  ).toBeInTheDocument();
  expect(tauri.invoke).not.toHaveBeenCalled();
});

it("keeps an edited server's slot when the backend can't return values", async () => {
  const user = userEvent.setup();
  const { backend, save } = hosted({ servers: [github], enabledInherited: [] });
  show(backend);
  await user.click(
    await screen.findByRole("button", { name: "github actions" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
  const url = screen.getByLabelText("URL");
  await user.clear(url);
  await user.type(url, "https://api.example.com/v2/mcp");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(save.mock.calls[0]?.[0]).toEqual({
    servers: [{ ...github, url: "https://api.example.com/v2/mcp" }],
    enabledInherited: [],
  });
  expect(save.mock.calls[0]?.[1]).toEqual([]);
});

it("shows the backend's notice", async () => {
  const { backend } = hosted({ servers: [], enabledInherited: [] });
  show({ ...backend, notice: "The harness config couldn't be read" });
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The harness config couldn't be read",
  );
});
