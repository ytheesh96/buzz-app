// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useMemo, useState } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { AgentsContext } from "../agents/react";
import type { Agents, ConversationPick, Models } from "../agents/service";
import type { ProfileQueries } from "../relay/profile-directory";
import { ComposerModels, type DraftPicks } from "./ComposerModels";

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

afterEach(cleanup);

const pubkey = "a".repeat(64);
const profiles: ProfileQueries = {
  snapshot: () => new Map(),
  subscribe: () => () => {},
  ensure: async () => {},
};
const efforts = [
  { id: "low", label: "Low" },
  { id: "high", label: "High" },
];
/** A conversation's catalog from a host that saves picks: Sonnet at High is
 * the chat's own setting, so it is `current` and `saved`. */
const savedCatalog: Models = {
  current: "sonnet",
  savesPicks: true,
  saved: { model: "sonnet", effort: "high" },
  models: [
    { id: "opus", label: "Opus 5.5", effort: "high", efforts },
    { id: "sonnet", label: "Sonnet", effort: "high", efforts },
  ],
};

function Harness({
  catalog,
  savePick,
  onChange,
  resettable = false,
}: {
  catalog: Models;
  savePick: (
    key: string,
    place: unknown,
    pick: ConversationPick | null,
  ) => Promise<boolean>;
  onChange?: (value: DraftPicks) => void;
  resettable?: boolean;
}) {
  const [value, setValue] = useState<DraftPicks>({});
  const agents = useMemo(() => {
    const snapshot = {
      status: "ready" as const,
      agents: [
        {
          pubkey,
          key: `key-${pubkey.slice(0, 4)}`,
          name: "Haiku",
          type: "local.buzz-host/omarchy",
          config: {},
        },
      ],
    };
    const types = [
      {
        key: "local.buzz-host/omarchy",
        id: "omarchy",
        models: async () => catalog,
      },
    ];
    return {
      find: (key: string) =>
        snapshot.agents.find((agent) => agent.pubkey === key),
      subscribe: () => () => {},
      snapshot: () => snapshot,
      types: () => types,
      savePick,
    } as unknown as Agents;
  }, [catalog, savePick]);
  const place = useMemo(() => ({ channelId: "c1", root: "r1" }), []);
  const pubkeys = useMemo(() => [pubkey], []);
  return (
    <AgentsContext.Provider value={agents}>
      <ComposerModels
        pubkeys={pubkeys}
        profiles={profiles}
        media={() => undefined}
        value={value}
        disabled={false}
        resettable={resettable}
        explicitOnly={false}
        startsThread={false}
        place={place}
        onChange={(next) => {
          setValue(next);
          onChange?.(next);
        }}
        focusAfterPickerRemoval={() => {}}
        onResolved={() => {}}
      />
    </AgentsContext.Provider>
  );
}

it("shows the chat's saved model and effort, and says the pick is for this chat", async () => {
  const savePick = vi.fn(async () => true);
  render(<Harness catalog={savedCatalog} savePick={savePick} />);

  const trigger = await screen.findByRole("button", {
    name: "Model and effort for this chat",
  });
  // The pill shows the saved choice with no draft pick at all.
  await waitFor(() => expect(trigger).toHaveAttribute("data-selected"));
  const user = userEvent.setup();
  await user.hover(trigger);
  expect(await screen.findByRole("tooltip")).toHaveTextContent(
    "this chat: Sonnet · High",
  );
  await user.unhover(trigger);
  await user.click(trigger);
  expect(
    await screen.findByRole("button", { name: "Model for Haiku in this chat" }),
  ).toHaveTextContent("Sonnet");
  expect(savePick).not.toHaveBeenCalled();
});

it("saves a model pick as the chat's setting, keeping the saved effort it supports", async () => {
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  const savePick = vi.fn(async () => true);
  const changes = vi.fn();
  render(
    <Harness catalog={savedCatalog} savePick={savePick} onChange={changes} />,
  );

  await user.click(
    await screen.findByRole("button", {
      name: "Model and effort for this chat",
    }),
  );
  await user.click(
    await screen.findByRole("button", { name: "Model for Haiku in this chat" }),
  );
  fireEvent.click(
    await screen.findByRole("menuitemradio", { name: "Opus 5.5" }),
  );

  await waitFor(() => expect(savePick).toHaveBeenCalledTimes(1));
  // The agent's key, the composer's place, and the pick: written through.
  expect(savePick).toHaveBeenCalledWith(
    `key-${pubkey.slice(0, 4)}`,
    { channelId: "c1", root: "r1" },
    { model: "opus", effort: "high" },
  );
  // The pick still rides the next message as a draft pick.
  expect(changes).toHaveBeenLastCalledWith({
    [pubkey]: {
      model: "opus",
      effort: "high",
      type: "local.buzz-host/omarchy",
    },
  });
});

it("resets the chat's saved model and effort", async () => {
  const user = userEvent.setup();
  const savePick = vi.fn(async () => true);
  render(<Harness catalog={savedCatalog} savePick={savePick} />);

  await user.click(
    await screen.findByRole("button", {
      name: "Model and effort for this chat",
    }),
  );
  await user.click(
    await screen.findByRole("button", { name: "Reset model and effort" }),
  );
  await waitFor(() =>
    expect(savePick).toHaveBeenCalledWith(
      `key-${pubkey.slice(0, 4)}`,
      { channelId: "c1", root: "r1" },
      null,
    ),
  );
});

it("says when a pick couldn't be saved: it then holds for the next run only", async () => {
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  const savePick = vi.fn(async () => {
    throw new Error("Unknown method chat.settings.set");
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  render(<Harness catalog={savedCatalog} savePick={savePick} />);

  await user.click(
    await screen.findByRole("button", {
      name: "Model and effort for this chat",
    }),
  );
  await user.click(
    await screen.findByRole("button", { name: "Model for Haiku in this chat" }),
  );
  fireEvent.click(
    await screen.findByRole("menuitemradio", { name: "Opus 5.5" }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Haiku's choice couldn't be saved for this chat; it applies to the next run only.",
  );
  warn.mockRestore();
});

it("keeps next-run copy and saves nothing where the host doesn't save picks", async () => {
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  const savePick = vi.fn(async () => true);
  const { savesPicks: _, saved: __, ...older } = savedCatalog;
  render(
    <Harness catalog={{ ...older, current: "opus" }} savePick={savePick} />,
  );

  const trigger = await screen.findByRole("button", {
    name: "Model and effort for the next run",
  });
  expect(trigger).not.toHaveAttribute("data-selected");
  await user.click(trigger);
  await user.click(
    await screen.findByRole("button", { name: "Model for Haiku's next run" }),
  );
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "Sonnet" }));
  await waitFor(() => expect(trigger).toHaveAttribute("data-selected"));
  expect(savePick).not.toHaveBeenCalled();
});

/** A Claude Code chat whose saved model is a Hermes one (saved before the
 * agent moved runtimes): buzz-host reports it as `stale`, not as current. */
const staleCatalog: Models = {
  current: "opus",
  savesPicks: true,
  stale: { model: "opencode-go:deepseek-v4.1-flash" },
  models: [
    { id: "opus", label: "Opus 5.5", effort: "high", efforts },
    { id: "sonnet", label: "Sonnet", effort: "high", efforts },
  ],
};

it("never shows a stale saved model, and picking the default model replaces it", async () => {
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  const savePick = vi.fn(async () => true);
  render(<Harness catalog={staleCatalog} savePick={savePick} />);

  const trigger = await screen.findByRole("button", {
    name: "Model and effort for this chat",
  });
  await user.click(trigger);
  const modelButton = await screen.findByRole("button", {
    name: "Model for Haiku in this chat",
  });
  expect(modelButton).toHaveTextContent("Opus 5.5");
  expect(document.body).not.toHaveTextContent("opencode-go");
  await user.click(modelButton);
  fireEvent.click(
    await screen.findByRole("menuitemradio", { name: "Opus 5.5" }),
  );

  await waitFor(() =>
    expect(savePick).toHaveBeenCalledWith(
      `key-${pubkey.slice(0, 4)}`,
      { channelId: "c1", root: "r1" },
      { model: "opus" },
    ),
  );
});

it("clears a stale saved model when only the effort is picked", async () => {
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  const savePick = vi.fn(async () => true);
  render(<Harness catalog={staleCatalog} savePick={savePick} />);

  await user.click(
    await screen.findByRole("button", {
      name: "Model and effort for this chat",
    }),
  );
  const slider = await screen.findByLabelText(/^Effort for Haiku/);
  slider.focus();
  await user.keyboard("{ArrowLeft}");

  await waitFor(() =>
    expect(savePick).toHaveBeenCalledWith(
      `key-${pubkey.slice(0, 4)}`,
      { channelId: "c1", root: "r1" },
      { model: "default", effort: "low" },
    ),
  );
});

it("offers Reset for a stale saved model alone", async () => {
  const user = userEvent.setup();
  const savePick = vi.fn(async () => true);
  render(<Harness catalog={staleCatalog} savePick={savePick} />);

  await user.click(
    await screen.findByRole("button", {
      name: "Model and effort for this chat",
    }),
  );
  await user.click(
    await screen.findByRole("button", { name: "Reset model and effort" }),
  );
  await waitFor(() =>
    expect(savePick).toHaveBeenCalledWith(
      `key-${pubkey.slice(0, 4)}`,
      { channelId: "c1", root: "r1" },
      null,
    ),
  );
});
