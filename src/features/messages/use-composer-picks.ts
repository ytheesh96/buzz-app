import {
  soloModelPicksKey,
  confirmedSoloModelPicks,
  parseSoloModelPicks,
  readSoloModelPicks,
  dropSoloModelPicks,
  rememberSoloModelPicks,
  type SavedSoloModelPicks,
  updateSoloModelPicks,
} from "./solo-model-picks";
import { subscribeModelPicks } from "./solo-model-picks-storage";
import {
  useEffect,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { DraftPicks } from "./ComposerModels";
import type { MessageComposerProps } from "./MessageComposer.types";

/** The composer's model and effort picks: a Solo chat's are kept in
 * storage across turns and mounts; other composers hold them in memory. */
export function useComposerPicks({
  scope,
  channelId,
  submission,
  ownSoloConversation,
  live,
}: {
  scope: string;
  channelId: string;
  submission: MessageComposerProps["submission"];
  ownSoloConversation: boolean;
  live: RefObject<boolean>;
}) {
  // A Solo chat keeps its explicit model/effort picks across turns and mounts.
  const stickyPicks = !!ownSoloConversation;
  const stickyPicksKey =
    submission?.modelPicksKey ?? soloModelPicksKey(channelId);
  // A remount reuses the picks another composer confirmed, so Send needs no
  // read. New chat keeps its loading gate: its settings, outside this
  // composer, stay editable until it starts.
  const reusePicks = stickyPicks && !submission;
  const [mountedPicks] = useState(() =>
    reusePicks ? confirmedSoloModelPicks(scope, stickyPicksKey) : undefined,
  );
  const [picksSnapshot, setPicksSnapshot] = useState<{
    picks: DraftPicks;
    revision: string | null | undefined;
  }>(() =>
    mountedPicks
      ? {
          picks: parseSoloModelPicks(mountedPicks.revision),
          revision: mountedPicks.version,
        }
      : { picks: {}, revision: stickyPicks ? undefined : null },
  );
  const [pickReadFailed, setPickReadFailed] = useState(false);
  const [picksLoaded, setPicksLoaded] = useState(
    !stickyPicks || !!mountedPicks,
  );
  const [pickReadPending, setPickReadPending] = useState(
    stickyPicks && !mountedPicks,
  );
  const committedPicks = useRef(picksSnapshot);
  const awaitingPickCommit = useRef<typeof picksSnapshot | undefined>(
    undefined,
  );
  useLayoutEffect(() => {
    committedPicks.current = picksSnapshot;
    if (awaitingPickCommit.current === picksSnapshot)
      awaitingPickCommit.current = undefined;
  }, [picksSnapshot]);
  const { picks } = picksSnapshot;
  const picksRevision = useRef(picksSnapshot.revision);
  const latestPicks = useRef(picksSnapshot);
  const setPicks = useCallback((next: DraftPicks, acknowledgeSave = false) => {
    const snapshot = { picks: next, revision: picksRevision.current };
    if (acknowledgeSave || awaitingPickCommit.current)
      awaitingPickCommit.current = snapshot;
    latestPicks.current = snapshot;
    setPicksSnapshot(snapshot);
  }, []);
  const unsavedDraft = useRef(false);
  const unsavedPicks = useRef(
    new Map<
      string,
      { pick: DraftPicks[string] | undefined; pending: boolean }
    >(),
  );
  const pendingPickSaves = useRef(0);
  const [pickStorageFailed, setPickStorageFailed] = useState(false);
  const pickReadRequest = useRef(0);
  // A peer's change notification can arrive after its write commits, so a
  // copy is unconfirmed until this mount reads. Send waits for the newest
  // read in flight; from the first render, that is the mount's read, which
  // its effect starts.
  const [mountPickRead] = useState(() => {
    let start: (read: Promise<void>) => void = () => {};
    const read = new Promise<void>((resolve) => {
      start = resolve;
    });
    return { read, start };
  });
  const pendingPickRead = useRef<Promise<void> | undefined>(
    stickyPicks ? mountPickRead.read : undefined,
  );
  const applyPicks = useCallback(
    ({ revision, version }: SavedSoloModelPicks) => {
      const unchanged =
        latestPicks.current.revision === version && !unsavedPicks.current.size;
      picksRevision.current = version;
      if (!unchanged) {
        const merged = { ...parseSoloModelPicks(revision) };
        for (const [pubkey, { pick }] of unsavedPicks.current) {
          if (pick) merged[pubkey] = pick;
          else delete merged[pubkey];
        }
        setPicks(merged, true);
      }
      setPickReadFailed(false);
      setPicksLoaded(true);
      setPickReadPending(false);
      setPickStorageFailed(
        [...unsavedPicks.current.values()].some((intent) => !intent.pending),
      );
    },
    [setPicks],
  );
  // `reuse`: start from confirmed picks and reread without holding Send. A
  // change notification always holds Send until its reread.
  const refreshPicks = useCallback(
    (reuse = false) => {
      const request = ++pickReadRequest.current;
      const confirmed = reuse
        ? confirmedSoloModelPicks(scope, stickyPicksKey)
        : undefined;
      const read = readSoloModelPicks(scope, stickyPicksKey);
      const current = () => live.current && request === pickReadRequest.current;
      if (confirmed) applyPicks(confirmed);
      else {
        picksRevision.current = undefined;
        setPickReadPending(true);
      }
      const settled = (async () => {
        try {
          const saved = await read;
          if (!current()) return;
          applyPicks(saved);
          rememberSoloModelPicks(scope, stickyPicksKey, saved);
        } catch {
          if (current()) {
            dropSoloModelPicks(scope, stickyPicksKey);
            picksRevision.current = undefined;
            setPickReadFailed(true);
            setPickReadPending(false);
          }
        }
      })();
      pendingPickRead.current = settled;
      mountPickRead.start(settled);
      void settled.then(() => {
        if (pendingPickRead.current === settled)
          pendingPickRead.current = undefined;
      });
      return settled;
    },
    [scope, stickyPicksKey, applyPicks, mountPickRead, live],
  );
  useEffect(() => {
    if (!stickyPicks) return;
    const stop = subscribeModelPicks(scope, () => void refreshPicks());
    void refreshPicks(reusePicks);
    return () => {
      stop();
      pickReadRequest.current++;
    };
  }, [scope, stickyPicks, reusePicks, refreshPicks]);
  const changePicks = (
    next: DraftPicks,
    resetPubkeys: readonly string[] = [],
  ) => {
    const before = picks;
    const changedKeys = new Set([...Object.keys(before), ...Object.keys(next)]);
    for (const pubkey of [...changedKeys])
      if (JSON.stringify(before[pubkey]) === JSON.stringify(next[pubkey]))
        changedKeys.delete(pubkey);
    for (const pubkey of resetPubkeys) changedKeys.add(pubkey);
    if (!stickyPicks) {
      setPicks(next);
      return;
    }
    // Each queued action owns only its mutations, plus previously failed edits.
    // Replaying another pending action here could undo a later cross-window edit.
    const edits = new Map(
      [...unsavedPicks.current].filter(([, intent]) => !intent.pending),
    );
    for (const pubkey of changedKeys) {
      const intent = { pick: next[pubkey], pending: true };
      unsavedPicks.current.set(pubkey, intent);
      edits.set(pubkey, intent);
    }
    for (const intent of edits.values()) intent.pending = true;
    setPicks(next);
    submission?.unsaved?.(true);
    pendingPickSaves.current++;
    void updateSoloModelPicks(
      scope,
      stickyPicksKey,
      new Map([...edits].map(([pubkey, { pick }]) => [pubkey, pick])),
    )
      .then(async () => {
        for (const [pubkey, intent] of edits)
          if (unsavedPicks.current.get(pubkey) === intent)
            unsavedPicks.current.delete(pubkey);
        // Reread after commit: a peer may already have committed another edit.
        await refreshPicks();
      })
      .catch(() => {
        for (const intent of edits.values()) intent.pending = false;
      })
      .finally(() => {
        pendingPickSaves.current--;
        if (live.current) {
          setPickStorageFailed(
            [...unsavedPicks.current.values()].some(
              (intent) => !intent.pending,
            ),
          );
          submission?.unsaved?.(
            unsavedDraft.current || unsavedPicks.current.size > 0,
          );
        }
      });
  };
  return {
    picksSnapshot,
    unsavedDraft,
    unsavedPicks,
    stickyPicks,
    setPicks,
    committedPicks,
    reusePicks,
    pendingPickRead,
    picksRevision,
    pickReadFailed,
    pendingPickSaves,
    awaitingPickCommit,
    pickReadPending,
    picks,
    picksLoaded,
    changePicks,
    refreshPicks,
    pickStorageFailed,
  };
}
