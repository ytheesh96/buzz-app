import { expect, it, vi } from "vitest";
import type { Agent } from "../../features/agents/types";
import type { RelaySession } from "../../features/relay/session";
import { outgoingMentionPolicy } from "./mention-policy";

it("uses only cached profiles in the sending session and never waits for a lookup", () => {
  const agent = {
    pubkey: "nova",
    owner: "me",
    sharedChannels: { minimizeMentions: true },
  } as Agent;
  const members = ["me", "nova", "peer"];
  const profiles = new Map([["me", { isAgent: false }]]);
  const ensure = vi.fn();
  const session = {
    scope: "community",
    viewer: "me",
    channels: { list: () => ({ channels: [{ id: "room", members }] }) },
    agentChoices: { snapshot: () => ({ identities: [agent] }) },
    profiles: { snapshot: () => profiles, ensure },
  } as unknown as RelaySession;
  let current = session;
  const policy = outgoingMentionPolicy(
    { find: (key) => (key === agent.pubkey ? agent : undefined) },
    () => current,
  );
  const input = {
    scope: session.scope,
    viewer: "me",
    channelId: "room",
    recipients: [agent.pubkey],
  };

  expect(policy.requestTitle(input)).toBe(false);
  profiles.set("peer", { isAgent: false });
  expect(policy.requestTitle(input)).toBe(true);
  expect(policy.requestTitle({ ...input, scope: "other" })).toBe(false);
  current = { ...session, viewer: "other" };
  expect(policy.requestTitle(input)).toBe(false);
  expect(ensure).not.toHaveBeenCalled();
});
