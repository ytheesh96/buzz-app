import {
  draftGif,
  type useGifDraftPreview,
} from "../../bundled/emoji/GifDraftPreview";
import { rememberMention } from "./mention-history";
import {
  readComposerSnapshot,
  composerMarkdownContext,
  markdownRanges,
} from "./composer-document";
import type { useMessageEdit } from "./useMessageEdit";
import { editMentionText } from "./message-edit";
import { useEffect, useRef } from "react";
import type { ComposerSession } from "./composer-session";
import type { RelaySession } from "../relay/session";
import { isEmojiOnly } from "./emoji-size";
import {
  MAX_DRAFT_GIFS,
  mentionBoundary,
  editorMention,
  hasHumanMentionSelection,
  stageableGif,
  type MentionDraft,
  type MentionRecipient,
} from "./mention-draft";
import { normalizeName } from "../search/person-match";
import type {
  CompletionPending,
  CompletionQuery,
  CompletionResolution,
  ComposerObservation,
  ComposerResource,
} from "../conversation/contracts";
import { chosenWorkspace } from "../conversation/workspace-completion";
import {
  MENTION_RESOLVE_TIMEOUT_MS,
  type HostCompletionEdit,
} from "../conversation/completion";
import type { useCompletionEditor } from "../conversation/useCompletionEditor";
import { composerMarkdown } from "./composer-markdown";
import type { ComposerInputElement } from "./composer-dom";
import type { MessageComposerProps } from "./MessageComposer.types";
import { type PendingRefusal, wellFormedRecipient } from "./composer-helpers";
import type { Dispatch, RefObject, SetStateAction } from "react";

/** Editing the draft from outside the keyboard: inserted text, emoji, GIFs,
 * mentions and resources, completions, recipient replacement, and the
 * pending mentions a Space held before the chooser could decide. */
export function useComposerInsertion({
  session,
  channelId,
  workspace,
  permitted,
  solo,
  value,
  valueRef,
  admits,
  input,
  saveDraft,
  setError,
  editing,
  replacingRef,
  editingDisabled,
  gifPreview,
  outbox,
  emojiCatalog,
  completion,
}: {
  session: ComposerSession | RelaySession;
  channelId: string;
  workspace: MessageComposerProps["workspace"];
  permitted: RefObject<boolean>;
  solo: boolean;
  value: MentionDraft;
  valueRef: RefObject<MentionDraft>;
  admits: () => (pubkey: string) => boolean;
  input: RefObject<ComposerInputElement | null>;
  saveDraft: (
    next: MentionDraft,
    source?: "action" | "editor" | "prefill",
  ) => void;
  setError: Dispatch<SetStateAction<string | undefined>>;
  editing: ReturnType<typeof useMessageEdit>;
  replacingRef: RefObject<
    | {
        id: string;
        at: number;
        parentId?: string;
        mediaTargetUrl?: string;
        chips?: true;
      }
    | undefined
  >;
  editingDisabled: boolean;
  gifPreview: ReturnType<typeof useGifDraftPreview>;
  outbox: (ComposerSession | RelaySession)["outbox"];
  emojiCatalog: ReturnType<
    (ComposerSession | RelaySession)["emoji"]["snapshot"]
  >;
  completion: ReturnType<typeof useCompletionEditor>;
}) {
  // DOM props are committed before child layout effects; closures can still
  // carry the preceding render's enabled state during that interval.
  const editable = () =>
    permitted.current &&
    !editingDisabled &&
    !!outbox?.supports(9) &&
    !!input.current?.isConnected &&
    !input.current.disabled &&
    !input.current.readOnly;
  /** Like `insertTerminated`, counting a typed terminator alone as inserted. */
  function insert(...args: Parameters<typeof insertTerminated>) {
    return !!insertTerminated(...args);
  }
  function insertTerminated(
    text: string,
    recipient?: MentionRecipient,
    range?: CompletionQuery,
    /** The typed key that ended the query: a closing emoji colon, or the key
     * that follows a mention in place of its space. */
    terminator?: string,
    focus = true,
  ) {
    const field = input.current;
    if (!editable() || !field || typeof text !== "string") return false;
    // Edits replace prose; they do not change the original notification recipients.
    if (editing.target && recipient) {
      text = editMentionText(recipient, terminator);
      recipient = undefined;
      terminator = undefined;
    }
    if (recipient && !admits()(recipient.pubkey)) {
      setError(
        "This recipient is no longer available. Remove it or refresh choices.",
      );
      return false;
    }
    if (recipient && valueRef.current.recipients.length >= 32) {
      setError("Choose at most 32 recipients");
      return false;
    }
    completion.invalidate();
    const selected = recipient && editorMention(recipient);
    const inserted = field.insertText(text, selected, range, terminator, focus);
    if (!inserted) {
      setError("Message is too long to insert text");
      return false;
    }
    if (recipient) rememberMention(session, channelId, recipient.pubkey);
    setError(undefined);
    return inserted;
  }
  /** Completed and picked emoji are followed by a space, so typing continues
   * as a new word. A space or tab already at `at` is reused: the caret moves
   * past it instead of doubling it. */
  function insertEmoji(
    text: string,
    at: number,
    range?: CompletionQuery,
    terminator?: string,
  ) {
    const separated = /^[ \t]/.test(valueRef.current.text.slice(at));
    const start = range?.start ?? input.current?.selectionStart ?? at;
    const value =
      /^:\d{1,64}:/.test(text) &&
      /\d/.test(valueRef.current.text[start - 1] ?? "")
        ? ` ${text}`
        : text;
    const inserted = insertTerminated(
      separated ? value : `${value} `,
      undefined,
      range,
      terminator,
    );
    if (!inserted) return false;
    const field = input.current;
    const end = field?.selectionEnd ?? 0;
    // A typed colon can land without conversion at the length limit; the
    // caret then stays after the literal colon.
    if (separated && field?.value.slice(end - text.length, end) === text)
      field.setSelectionRange(end + 1, end + 1);
    return inserted;
  }
  function insertToolText(text: string) {
    const end = input.current?.selectionEnd;
    return (
      attachGif(text) ??
      (end !== undefined && isEmojiOnly(text, emojiCatalog.entries)
        ? !!insertEmoji(text, end)
        : insert(text))
    );
  }
  /** A tool's lone GIF joins the attachment row, sent after the caption like
   * the row's other media, rather than sitting in prose at the caret. An edit
   * has no attachment row, so its GIF stays in the text. */
  function attachGif(text: string) {
    if (
      !gifPreview ||
      editing.target ||
      replacingRef.current ||
      !stageableGif(text) ||
      !draftGif(text, session.media)
    )
      return;
    if (!editable()) return false;
    const current = valueRef.current.gifs ?? [];
    if (!current.includes(text)) {
      if (current.length >= MAX_DRAFT_GIFS) {
        setError(`Attach at most ${MAX_DRAFT_GIFS} GIFs per message.`);
        return false;
      }
      const next = { ...valueRef.current, gifs: [...current, text] };
      if (composerMarkdown(next).length > 16000) {
        setError("Message is too long to attach this GIF");
        return false;
      }
      saveDraft(next);
    }
    setError(undefined);
    input.current?.focus();
    return true;
  }
  // A Space typed before the chooser could decide holds its name as a chip
  // with no recipient; the provider's resolver settles it off-screen. The
  // chip's id keys its resolver here, and the draft says which chips exist.
  const pendingMentions = useRef(
    new Map<
      string,
      {
        resolve: CompletionPending["resolve"];
        explicit?: true;
        controller?: AbortController | undefined;
        /** Settles with the typed name and why when the chip returned to prose. */
        settled?: Promise<PendingRefusal | undefined> | undefined;
      }
    >(),
  );
  function settlePendingMention(
    id: string,
    recipient: MentionRecipient | null,
    signal: AbortSignal,
  ) {
    const entry = pendingMentions.current.get(id);
    if (!entry || signal.aborted) return;
    // Exactly what Tab would have inserted: well formed (the resolution is a
    // provider's answer), admitted now, within the cap.
    const reason: PendingRefusal["reason"] | undefined = !wellFormedRecipient(
      recipient,
    )
      ? "unresolved"
      : !admits()(recipient.pubkey)
        ? "unavailable"
        : valueRef.current.recipients.length >= 32
          ? "limit"
          : undefined;
    const accepted =
      recipient && !reason
        ? {
            pubkey: recipient.pubkey,
            name: recipient.name,
            ...(entry.explicit ? { explicit: true as const } : {}),
            ...(recipient.agent === true ? { agent: true as const } : {}),
          }
        : null;
    const name = valueRef.current.pending?.find((chip) => chip.id === id)?.name;
    // Held through an IME composition, the outcome is a promise: the chip is
    // still pending until the replay, so the entry stays until it lands.
    return Promise.resolve(
      input.current?.settlePendingMention(id, accepted) ?? false,
    ).then((applied) => settled(id, accepted, applied, name ?? "", reason));
  }
  function settled(
    id: string,
    accepted: MentionRecipient | null,
    applied: boolean,
    name: string,
    reason: PendingRefusal["reason"] | undefined,
  ): PendingRefusal | undefined {
    const entry = pendingMentions.current.get(id);
    if (!entry) return;
    if (!applied) {
      // The chip left the draft in the commit before the effect below could
      // abort this resolution. Keep its resolver: redo restores the chip under
      // the same id, and the effect starts it again.
      entry.controller = undefined;
      entry.settled = undefined;
      return;
    }
    pendingMentions.current.delete(id);
    if (
      accepted &&
      valueRef.current.recipients.some((p) => p.pubkey === accepted.pubkey)
    ) {
      rememberMention(session, channelId, accepted.pubkey);
      return;
    }
    // Accepted but written as text: its current name overran the length limit.
    return {
      name,
      reason:
        reason ??
        (valueRef.current.recipients.length >= 32 ? "limit" : "length"),
    };
  }
  function resolvePendingMention(id: string) {
    const entry = pendingMentions.current.get(id);
    if (!entry) return;
    if (!entry.controller) {
      const controller = new AbortController();
      entry.controller = controller;
      entry.settled = resolveChip(
        id,
        (s) => bounded(entry.resolve, s),
        controller.signal,
      );
    }
    return entry.settled;
  }
  /** One resolution per chip, through the longer names it continues into:
   * a chip whose name only longer known names kept from selecting extends
   * over the words typed after it when they complete one, and that name is
   * resolved under the same signal. Anything else returns it to prose, and
   * the promise settles with the typed name it returned and why. */
  async function resolveChip(
    id: string,
    resolve: CompletionPending["resolve"],
    signal: AbortSignal,
  ): Promise<PendingRefusal | undefined> {
    const outcome = await resolve(signal).catch(() => null);
    if (signal.aborted) return;
    if (!outcome || !("continued" in outcome))
      return settlePendingMention(id, outcome, signal);
    const next = typedContinuation(id, outcome.continued);
    const extended =
      next &&
      (await Promise.resolve(
        input.current?.extendPendingMention(id, next.remainder) ?? false,
      ));
    if (signal.aborted) return;
    if (next && extended)
      return resolveChip(id, (s) => bounded(next.resolve, s), signal);
    return settlePendingMention(id, null, signal);
  }
  /** `resolve` held to `MENTION_RESOLVE_TIMEOUT_MS`. The contract does not
   * ask a provider to time itself, so the host bounds every link: the first
   * resolution and each longer name a chip extends into. The bundled resolver
   * races its first resolution against the same constant, redundant under
   * this but harmless, and answers a chained resolve at once over the page it
   * already read. Expiry is null, prose, as the resolver's own bound is.
   * The provider gets its own signal, which follows the chip's and is also
   * aborted at expiry, so work that outlives the bound is told to stop; and
   * the chip's abort clears the timer, so a provider that ignores it leaves
   * nothing running after Backspace or unmount. */
  function bounded(
    resolve: CompletionPending["resolve"],
    signal: AbortSignal,
  ): Promise<CompletionResolution> {
    return new Promise((settle) => {
      const own = new AbortController();
      const timer = setTimeout(() => {
        settle(null);
        end();
      }, MENTION_RESOLVE_TIMEOUT_MS);
      const end = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", end);
        own.abort();
      };
      signal.addEventListener("abort", end, { once: true });
      resolve(own.signal)
        .then(settle, () => settle(null))
        .finally(end);
    });
  }
  /** The longest of `continued` that the chip's name plus the words typed
   * after it, up to a name boundary, spell: the name Space would have needed
   * typed in full. None when the words complete no name or stop mid-word.
   * The remainder ends on the name's last character: `normalizeName` trims,
   * so `Example ` spells the same name as `Example`, and extending over the
   * separator would join the chip to whatever is typed after it. */
  function typedContinuation(
    id: string,
    continued: readonly CompletionPending[],
  ) {
    const chip = valueRef.current.pending?.find((item) => item.id === id);
    if (!chip) return undefined;
    const { text } = valueRef.current;
    const names = new Map(continued.map((c) => [normalizeName(c.name), c]));
    const longest = Math.max(...[...names.keys()].map((n) => n.length));
    let found:
      | { remainder: string; resolve: CompletionPending["resolve"] }
      | undefined;
    for (let end = chip.end + 1; end <= text.length; end++) {
      const remainder = text.slice(chip.end, end);
      const name = normalizeName(chip.name + remainder);
      if (name.length > longest) break;
      if (/\s$/u.test(remainder) || !mentionBoundary(text, end)) continue;
      const next = names.get(name);
      if (next) found = { remainder, resolve: next.resolve };
    }
    return found;
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reconciles resolvers against the chips in the draft; the helpers read current refs.
  useEffect(() => {
    const alive = new Set(value.pending?.map((chip) => chip.id));
    for (const [id, entry] of pendingMentions.current) {
      if (alive.has(id)) resolvePendingMention(id);
      else if (entry.controller) {
        // Backspace, undo or Clear removed the chip. Redo brings it back under
        // the same id, and this effect starts its resolution again.
        entry.controller.abort();
        entry.controller = undefined;
        entry.settled = undefined;
      }
    }
  }, [value.pending]);
  useEffect(
    () => () => {
      for (const entry of pendingMentions.current.values())
        entry.controller?.abort();
    },
    [],
  );
  function insertMention(recipient: MentionRecipient) {
    if (!wellFormedRecipient(recipient)) return false;
    if (!solo || editing.target)
      return insert(`@${recipient.name} `, recipient);
    return keepProseCaret((at) =>
      insert(`@${recipient.name} `, recipient, at, undefined, false),
    );
  }
  /** Solo chats address agents up front: a picked tag joins the leading tags,
   * wherever the caret is. The insertion maps the caret, so the caret and its
   * Undo both stay in the prose it was in. */
  function keepProseCaret(add: (at: CompletionQuery) => boolean, focus = true) {
    const before = valueRef.current;
    let start = 0;
    for (const tag of [...before.recipients].sort(
      (a, b) => a.start - b.start,
    )) {
      if (tag.start !== start || !/[ \t]/.test(before.text[tag.end] ?? ""))
        break;
      start = tag.end;
      while (/[ \t]/.test(before.text[start] ?? "")) start++;
    }
    const caret = input.current?.selectionStart ?? before.text.length;
    if (!add({ start, end: start, query: "" })) return false;
    // A caret among the leading tags has no prose to stay in.
    if (caret < start)
      input.current?.setSelectionRange(
        valueRef.current.text.length,
        valueRef.current.text.length,
      );
    if (focus) input.current?.focus();
    return true;
  }
  function insertMentions(
    recipients: readonly MentionRecipient[],
    range?: CompletionQuery,
  ) {
    if (
      !Array.isArray(recipients) ||
      !recipients.length ||
      recipients.some(
        (person) =>
          !person ||
          typeof person.pubkey !== "string" ||
          !/^[0-9a-f]{64}$/.test(person.pubkey) ||
          typeof person.name !== "string" ||
          !person.name.trim(),
      )
    )
      return false;
    const unique = [
      ...new Map(
        recipients.map((person) => [person.pubkey, editorMention(person)]),
      ).values(),
    ];
    if (unique.length > 32) {
      setError("Choose at most 32 recipients");
      return false;
    }
    if (
      !permitted.current ||
      editingDisabled ||
      !outbox?.supports(9) ||
      !input.current?.isConnected ||
      input.current.disabled ||
      input.current.readOnly
    )
      return false;
    // Message edits only add references, never new notification intent.
    if (editing.target)
      return insert(
        unique.map((person) => editMentionText(person)).join(""),
        undefined,
        range,
      );
    const admitted = admits();
    if (unique.some((person) => !admitted(person.pubkey))) {
      setError(
        "A team member is no longer available. Refresh choices before trying again.",
      );
      return false;
    }
    const text = unique.map((person) => `@${person.name} `).join("");
    if (
      !(solo && !range
        ? keepProseCaret(
            (at) =>
              !!input.current?.insertText(text, unique, at, undefined, false),
          )
        : input.current.insertText(text, unique, range))
    ) {
      setError(
        "The team would exceed the message length or 32-recipient limit. Nothing was added.",
      );
      return false;
    }
    completion.invalidate();
    for (const person of unique)
      rememberMention(session, channelId, person.pubkey);
    setError(undefined);
    return true;
  }
  function replaceRecipients(recipients: readonly MentionRecipient[]) {
    if (
      !Array.isArray(recipients) ||
      recipients.some(
        (person) =>
          !person ||
          typeof person.pubkey !== "string" ||
          !/^[0-9a-f]{64}$/.test(person.pubkey) ||
          typeof person.name !== "string" ||
          !person.name.trim(),
      ) ||
      !permitted.current ||
      editingDisabled ||
      editing.target ||
      !outbox?.supports(9) ||
      !input.current?.isConnected ||
      input.current.disabled ||
      input.current.readOnly
    )
      return false;
    const unique = [
      ...new Map(recipients.map((person) => [person.pubkey, person])).values(),
    ];
    const admitted = admits();
    if (unique.length > 32 || unique.some((person) => !admitted(person.pubkey)))
      return false;
    if (!input.current.replaceRecipients(unique.map(editorMention)))
      return false;
    completion.invalidate();
    setError(undefined);
    return true;
  }
  function replaceRecipientsIfEmpty(recipients: readonly MentionRecipient[]) {
    const current = valueRef.current;
    const prose = [...current.recipients]
      .sort((a, b) => b.start - a.start)
      .reduce(
        (text, tag) => text.slice(0, tag.start) + text.slice(tag.end),
        current.text,
      );
    return !prose.trim() && replaceRecipients(recipients);
  }
  function insertResource(resource: ComposerResource): true | string {
    if (
      !permitted.current ||
      editingDisabled ||
      !outbox?.supports(9) ||
      !input.current?.isConnected
    )
      return "The message can't be edited right now";
    completion.invalidate();
    return input.current.insertResource(resource);
  }
  function replaceCompletion(
    edit: HostCompletionEdit,
    query: CompletionQuery,
    observation: ComposerObservation,
    key?: string,
  ) {
    if (
      !completion.valid(observation) ||
      valueRef.current.text !== observation.text
    )
      return false;
    // A typed terminator (Space, closing punctuation after a name, the closing
    // emoji colon) stays literal in code. Tab, Enter and a click are not typed.
    const typed = key?.length === 1 ? key : undefined;
    if (typed) {
      const doc = readComposerSnapshot(valueRef.current.document);
      const context = doc
        ? composerMarkdownContext(doc)
        : { text: observation.text, protected: [] };
      if (
        [...context.protected, ...markdownRanges(context.text).literal].some(
          (r) => query.start < r.end && query.end > r.start,
        )
      )
        return false;
    }
    const chosen = chosenWorkspace(edit);
    if (chosen !== undefined) {
      // The chat's workspace leaves no text behind; the control shows it.
      if (!workspace || editing.target || !insert("", undefined, query))
        return false;
      workspace.choose(chosen);
      return true;
    }
    if ("pending" in edit && edit.pending) {
      // Edits replace prose and add no recipients, so a chip that may become
      // one has no place there: the typed key stays literal.
      const field = input.current;
      if (editing.target || !editable() || !field) return false;
      completion.invalidate();
      const id = field.insertPendingMention(edit.pending.name, query, typed);
      if (!id) return false;
      pendingMentions.current.set(id, {
        resolve: edit.pending.resolve,
        ...(hasHumanMentionSelection() ? { explicit: true } : {}),
      });
      setError(undefined);
      return true;
    }
    if ("mentions" in edit && edit.mentions)
      return insertMentions(edit.mentions, query);
    if ("mention" in edit && edit.mention)
      return insert(`@${edit.mention.name} `, edit.mention, query, typed);
    if ("token" in edit && edit.token) {
      if (editing.target) return false;
      completion.invalidate();
      return input.current?.insertToken(edit.token, query) ?? false;
    }
    if (typeof edit.text !== "string") return false;
    const terminator = key === ":" ? key : undefined;
    return isEmojiOnly(edit.text, emojiCatalog.entries)
      ? insertEmoji(edit.text, query.end, query, terminator)
      : insertTerminated(`${edit.text} `, undefined, query, terminator);
  }
  return {
    replaceRecipients,
    keepProseCaret,
    insert,
    resolvePendingMention,
    insertToolText,
    insertMention,
    insertMentions,
    replaceRecipientsIfEmpty,
    insertResource,
    replaceCompletion,
    pendingMentions,
  };
}
