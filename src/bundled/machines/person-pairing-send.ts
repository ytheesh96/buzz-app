// "Send to a person" in Your devices: the owner picks a community member;
// buzz-host mints an offer bound to their pubkey (`gateway.pair.start` with
// `person`, 24 hours, single use), native code seals it to them with NIP-44
// v2 and only the ciphertext goes into their DM (features/communities/
// person-pairing.ts has the member's side). The member's device signs the
// session and buzz-host confirms it on its own; the owner's list shows
// "Waiting for <name>…" until then (`gateway.pair.list`).
import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type PersonOffer,
  personPairingMessage,
} from "../../features/communities/person-pairing";
import type { RelaySession } from "../../features/relay/session";
import { parsePairingOffer } from "./machine-pairing";
import { untrustedText } from "./machine-devices";
import type { MachineClient } from "./machine-services";

const HEX64 = /^[0-9a-f]{64}$/;
const OFFER = /^[0-9a-f]{16}$/;
/** How often the owner's list asks about offers sent to people. */
export const PERSON_POLL_MS = 3000;

export type PersonPairingRow = Readonly<{
  offer: string;
  person: string;
  personName: string;
  state: "waiting" | "claimed" | "confirmed" | "refused" | "expired";
  /** Unix seconds. */
  expiresAt: number;
}>;

export function parsePersonPairings(raw: unknown): PersonPairingRow[] {
  const list = (raw as { pairings?: unknown } | null)?.pairings;
  if (!Array.isArray(list)) return [];
  const rows: PersonPairingRow[] = [];
  for (const item of list as Record<string, unknown>[]) {
    const state = item?.state;
    if (
      typeof item?.offer !== "string" ||
      !OFFER.test(item.offer) ||
      typeof item.person !== "string" ||
      !HEX64.test(item.person) ||
      typeof item.expiresAt !== "number" ||
      (state !== "waiting" &&
        state !== "claimed" &&
        state !== "confirmed" &&
        state !== "refused" &&
        state !== "expired")
    )
      continue;
    rows.push({
      offer: item.offer,
      person: item.person,
      personName: untrustedText(item.personName, 48),
      state,
      expiresAt: item.expiresAt,
    });
  }
  return rows;
}

/** "Waiting for Alex…" and the other states, in the owner's list. */
export function personPairingLine(row: PersonPairingRow, name: string) {
  switch (row.state) {
    case "waiting":
    case "claimed":
      return `Waiting for ${name}…`;
    case "confirmed":
      return `${name}'s device is paired`;
    case "refused":
      return `${name}'s device couldn't prove it's theirs`;
    case "expired":
      return `The offer to ${name} expired`;
  }
}

export type SendDeps = Readonly<{
  seal(recipient: string, offer: PersonOffer): Promise<string>;
}>;

const nativeSend: SendDeps = {
  seal: (recipient, offer) => invoke("person_pair_seal", { recipient, offer }),
};

/**
 * Starts an offer for `person`, seals it to them and sends it in their DM in
 * `community` through that community's `session`. A failed send cancels the
 * offer, so it never waits for a message that wasn't delivered.
 */
export async function sendPairingToPerson(
  {
    machineId,
    client,
    session,
    community,
    person,
  }: {
    machineId: string;
    client: MachineClient;
    session: RelaySession;
    community: string;
    person: Readonly<{ pubkey: string; name: string }>;
  },
  deps: SendDeps = nativeSend,
  signal: AbortSignal = new AbortController().signal,
) {
  const pubkey = person.pubkey.toLowerCase();
  if (!HEX64.test(pubkey)) throw new Error("Choose a community member.");
  const call = (method: string, params: Record<string, unknown>) =>
    client.call(method, params, { machineId });
  const raw = await call("gateway.pair.start", {
    person: pubkey,
    name: person.name,
  });
  const started = parsePairingOffer(raw);
  if (!started) throw new Error("The machine didn't return a pairing offer.");
  // A host that doesn't know person offers mints a plain one nobody confirms:
  // withdraw it.
  if ((raw as { person?: unknown } | null)?.person !== pubkey) {
    await call("gateway.pair.cancel", { offer: started.offer }).catch(() => {});
    throw new Error(
      "This machine can't send a pairing to a person yet. Update it first.",
    );
  }
  try {
    const sealed = await deps.seal(pubkey, {
      t: "buzz-person-pair/1",
      community,
      offer: started.offer,
      secret: started.secret,
      endpointAddr: started.gateway.endpointAddr,
      expiresAt: started.expiresAt,
      recipient: pubkey,
    });
    const channelId = await session.directMessages.open([pubkey], signal);
    const eventId = session.messages.send(
      channelId,
      personPairingMessage(sealed),
    );
    if (eventId)
      await session.directMessages.delivered(eventId, channelId, signal);
  } catch (error) {
    await call("gateway.pair.cancel", { offer: started.offer }).catch(
      () => undefined,
    );
    throw error;
  }
  return { offer: started.offer, expiresAt: started.expiresAt };
}

/** The offers this machine sent to people, polled while shown. */
export function usePersonPairings(
  machineId: string,
  client: MachineClient | undefined,
  enabled: boolean,
) {
  const [rows, setRows] = useState<PersonPairingRow[]>([]);
  const pollNow = useRef<() => void>(undefined);
  useEffect(() => {
    if (!enabled || !client) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      try {
        const next = parsePersonPairings(
          await client.call("gateway.pair.list", {}, { machineId }),
        );
        if (live) setRows(next);
      } catch {
        // Keep the last list; the next poll tries again.
      }
      if (live && !timer) timer = setTimeout(poll, PERSON_POLL_MS);
    };
    pollNow.current = () => void poll();
    void poll();
    return () => {
      live = false;
      pollNow.current = undefined;
      if (timer) clearTimeout(timer);
    };
  }, [machineId, client, enabled]);
  const refresh = useCallback(() => pollNow.current?.(), []);
  const cancel = useCallback(
    async (offer: string) => {
      if (!client) return;
      await client.call("gateway.pair.cancel", { offer }, { machineId });
      setRows((old) => old.filter((r) => r.offer !== offer));
    },
    [client, machineId],
  );
  return { rows, refresh, cancel };
}
