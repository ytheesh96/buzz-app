import { act } from "@testing-library/react";
import { vi } from "vitest";
import type { RelaySession } from "../relay/session";
import type { TypingEntry } from "../relay/typing";
export const agent = "a".repeat(64),
  human = "b".repeat(64),
  other = "c".repeat(64);
export const root = "d".repeat(64),
  secondRoot = "e".repeat(64);
export type Snapshot = ReturnType<RelaySession["agentActivity"]["snapshot"]>;
export function fixture(unloaded?: string) {
  const listeners = new Set<() => void>();
  let typing: readonly TypingEntry[] = [];
  let activity: Snapshot = {
    status: "listening",
    typing: [],
    records: [],
    turns: [],
    trimmed: 0,
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  let profiles = new Map<string, object>([
    [agent, { name: "Agent" }],
    [human, { name: "Human" }],
    [
      "public-agent",
      { name: "Sam’s assistant", isAgent: true, ownerPubkey: "sam" },
    ],
    [other, { name: "Other" }],
  ]);
  if (unloaded) profiles.delete(unloaded);
  const library = { identities: [{ pubkey: agent }, { pubkey: other }] };
  const rows = [
    { id: root, content: "First task" },
    { id: secondRoot, content: "Second task" },
  ];
  const ensure = vi.fn(async (..._args: unknown[]) => {});
  let evictions = 0;
  const session = {
    viewer: "viewer",
    typing: { snapshot: () => typing, subscribe },
    agentActivity: { snapshot: () => activity, subscribe },
    profiles: {
      snapshot: () => profiles,
      subscribe,
      ensure,
      evictions: () => evictions,
    },
    agentChoices: { snapshot: () => library, subscribe },
    channels: {
      window: () => ({ rows }),
      subscribeWindow: (_id: string, fn: () => void) => subscribe(fn),
      ensure,
    },
  } as unknown as RelaySession;
  return {
    session,
    ensure,
    evict() {
      act(() => {
        evictions += 1;
        for (const listener of listeners) listener();
      });
    },
    publishProfile(pubkey: string, profile: object) {
      act(() => {
        profiles = new Map([...profiles, [pubkey, profile]]);
        for (const listener of listeners) listener();
      });
    },
    update(entries: readonly TypingEntry[], patch: Partial<Snapshot> = {}) {
      act(() => {
        typing = entries;
        activity = { ...activity, ...patch };
        for (const listener of listeners) listener();
      });
    },
  };
}
export const entry = (
  pubkey = agent,
  threadRootId: string | undefined = root,
): TypingEntry => ({ pubkey, channelId: "channel", threadRootId });

export const telemetryTurn = (turnId: string, context?: string) => ({
  turn: {
    agent,
    channelId: "channel",
    turnId,
    state: "working" as const,
    timestamp: 100,
  },
  records: [
    ["turn_started", {}],
    ...(context
      ? [
          [
            "acp_write",
            {
              jsonrpc: "2.0",
              id: 1,
              method: "session/prompt",
              params: {
                sessionId: turnId,
                prompt: [
                  {
                    type: "text",
                    text: `<context>\n${context}\n</context>\n\nStop?`,
                  },
                ],
              },
            },
          ] as const,
        ]
      : []),
  ].map(([kind, payload], seq) => ({
    id: `${turnId}${seq}`,
    agent,
    channelIds: ["channel"],
    createdAt: 1,
    receivedAt: 100,
    kind: kind as string,
    plaintext: JSON.stringify({
      kind,
      channelId: "channel",
      turnId,
      seq,
      timestamp: "2026-10-29T12:00:00Z",
      payload,
    }),
  })),
});
export const telemetry = (...turns: ReturnType<typeof telemetryTurn>[]) => ({
  turns: turns.map((entry) => entry.turn),
  records: turns.flatMap((entry) => entry.records),
});
