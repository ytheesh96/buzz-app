import { expect, it, vi } from "vitest";
import type { AgentReads } from "../agents/reads";
import { type EventData, eventDto, type ReadFilter } from "../relay/events";
import { matchesEvent } from "../relay/projection";
import { keypair, message, ownedProfile, signed } from "../relay/testing";
import { readConversation } from "./conversation";

const owner = keypair();
const agent = keypair();
const stranger = keypair();
const profile = eventDto(await ownedProfile(agent, owner));
const change = (
  by: typeof owner,
  kind: number,
  target: EventData,
  content = "",
) =>
  signed(by, {
    kind,
    content,
    created_at: 50,
    tags: [
      ["h", "c"],
      ["e", target.id],
    ],
  });
const conversation = (
  read: (filters: readonly ReadFilter[]) => Promise<readonly EventData[]>,
  profiles = async () => {},
) =>
  readConversation(
    {
      read,
      profiles,
      profile: (pubkey: string) =>
        pubkey === agent.pubkey ? profile : undefined,
      authorNames: () => undefined,
      workflowAuthority: () => undefined,
    } as unknown as AgentReads,
    {
      label: "Test",
      event: message(owner, "c", "Now", 100),
      channelId: "c",
      channel: { dm: true },
      topLevel: false,
      unseen: (earlier) => earlier,
    },
  );

it("shows messages as they were edited, and leaves out deleted ones", async () => {
  const typo = message(owner, "c", "Deploy to prod", 10);
  const answer = message(agent, "c", "Long answer", 11);
  const gone = message(owner, "c", "Never mind", 12);
  const kept = message(owner, "c", "Keep this", 13);
  const relay = [
    typo,
    answer,
    gone,
    kept,
    change(owner, 40003, typo, "Deploy to staging"),
    // An owner may edit their agent's message; no one else may edit theirs.
    change(owner, 40003, answer, "Short answer"),
    change(stranger, 40003, kept, "Forged"),
    change(stranger, 5, kept),
    change(owner, 5, gone),
  ];
  const { context, total } = await conversation(async (filters) =>
    relay.filter((event) => filters.some((f) => matchesEvent(event, f))),
  );
  expect(context.map(({ content }) => content)).toEqual([
    "Deploy to staging",
    "Short answer",
    "Keep this",
  ]);
  expect(total).toBe(4);
});

it("shows no conversation rather than text that may have been replaced", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { context, total } = await conversation(async ([filter]) => {
    if (filter?.kinds?.includes(40003)) throw new Error("Timed out");
    return [message(owner, "c", "Maybe stale", 10)];
  });
  expect(context).toEqual([]);
  expect(total).toBe(1);
});

it("shows no conversation when it can't tell whose agent was edited", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const answer = message(agent, "c", "Maybe stale", 10);
  const relay = [answer, change(owner, 40003, answer, "Corrected")];
  const { context } = await conversation(
    async (filters) =>
      relay.filter((event) => filters.some((f) => matchesEvent(event, f))),
    async () => {
      throw new Error("Timed out");
    },
  );
  expect(context).toEqual([]);
});

it("needs no profile to leave out a message its agent's owner deleted", async () => {
  const kept = message(owner, "c", "Keep this", 10);
  const gone = message(agent, "c", "Never mind", 11);
  const deletion = signed(owner, {
    kind: 5,
    content: "",
    created_at: 50,
    tags: [
      ["h", "c"],
      ["e", gone.id],
      ["k", "9"],
    ],
  });
  const { context } = await conversation(
    async (filters) =>
      [kept, gone, deletion].filter((event) =>
        filters.some((f) => matchesEvent(event, f)),
      ),
    async () => {
      throw new Error("Timed out");
    },
  );
  expect(context.map(({ content }) => content)).toEqual(["Keep this"]);
});

it("reads past one message's many edits to the others' edits", async () => {
  const typo = message(owner, "c", "Deploy to prod", 10);
  const noisy = message(stranger, "c", "Noise", 11);
  const edit = change(stranger, 40003, noisy, "Noise");
  const relay: EventData[] = [
    // Newest first, as a relay answers; unverified here, so not signed.
    ...Array.from({ length: 500 }, (_, i) => ({
      ...edit,
      id: i.toString(16).padStart(64, "0"),
      created_at: 1_000 - i,
    })),
    change(owner, 40003, typo, "Do not deploy"),
    noisy,
    typo,
  ];
  const { context } = await conversation(async (filters) =>
    filters.flatMap((f) =>
      relay.filter((event) => matchesEvent(event, f)).slice(0, f.limit),
    ),
  );
  expect(context[0]?.content).toBe("Do not deploy");
});
