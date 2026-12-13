import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { ComposerInputElement } from "./composer-dom";
import type { MessageComposerProps } from "./MessageComposer.types";
import { typingThroughRelease } from "./composer-draft-saves";

/** The composer's focus on mount: typing carried across a reply hold's
 * release, and the conversation's initial focus. */
export function useComposerFocus({
  input,
  heldSlot,
  autoFocus,
  submission,
  disabled,
  replyHeld,
}: {
  input: RefObject<ComposerInputElement | null>;
  heldSlot: string | undefined;
  autoFocus: boolean | RefObject<HTMLElement | null>;
  submission: MessageComposerProps["submission"];
  disabled: boolean;
  replyHeld: boolean;
}) {
  const typedThroughRelease = useRef(false);
  // Typing continues across a release, which remounts this composer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: A hold and its release each mount their own composer.
  useLayoutEffect(() => {
    const key = !submission && heldSlot;
    if (!key) return;
    const editor = input.current;
    // Focus that moved on while the target loaded stays where it went.
    const resting =
      !document.activeElement || document.activeElement === document.body;
    const carried = typingThroughRelease.delete(key) && resting;
    // Effect replay recreates the editor at its start; the focused editor
    // keeps this release's caret after the draft.
    const replayed =
      typedThroughRelease.current && !!editor?.contains(document.activeElement);
    if (editor && (carried || replayed)) {
      typedThroughRelease.current = true;
      editor.focus();
      editor.setSelectionRange(editor.value.length, editor.value.length);
    }
    if (replyHeld)
      return () => {
        if (input.current?.contains(document.activeElement))
          typingThroughRelease.add(key);
      };
  }, []);
  const focusFromControl = useRef(
    typeof autoFocus === "object" ? autoFocus : undefined,
  );
  const focusOnMount = useRef(
    autoFocus && typeof document !== "undefined"
      ? typeof autoFocus === "boolean"
        ? document.activeElement
        : autoFocus.current
      : undefined,
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: `input` is the composer's editor ref, the same object every render.
  useEffect(() => {
    // A navigation/dialog owner may restore focus during this commit. Let that
    // explicit handoff win over the conversation's default initial focus. A
    // loading conversation defers it until its composer is first enabled.
    // Focus moved while the composer waits also ends it, even if that control
    // later unmounts: restoring an archived channel must not pull focus back.
    const endOnFocusMove = () => {
      const moved = (event: FocusEvent) => {
        if (event.target !== focusOnMount.current)
          focusOnMount.current = undefined;
      };
      document.addEventListener("focusin", moved, true);
      return () => document.removeEventListener("focusin", moved, true);
    };
    if (disabled) {
      // Disabling after the handoff ends it; re-enabling must not refocus.
      if (focusOnMount.current === input.current)
        focusOnMount.current = undefined;
      if (!focusOnMount.current) return;
      return endOnFocusMove();
    }
    if (!focusOnMount.current) return;
    const focus = () => {
      const handoff = focusFromControl.current;
      if (handoff && !handoff.current) return;
      const previous = focusOnMount.current;
      // A responsive draft detail hides its opening row while the thread loads.
      // That browser blur may leave body focused; a later focusin still cancels.
      if (
        !previous ||
        (previous !== document.activeElement &&
          (document.activeElement !== document.body ||
            (previous.isConnected &&
              (!focusFromControl.current ||
                previous.getClientRects().length > 0))))
      )
        return;
      const editor = input.current;
      if (!editor || editor.closest("[inert]")) return;
      // A conversation can finish loading behind an already-focused dialog,
      // menu, or open popup trigger. Its default focus must not interrupt that
      // explicit owner: moving focus away also dismisses non-modal menus. A
      // hover preview is transient and owns no focus.
      const owner = document.activeElement?.closest(
        'dialog[open], [aria-modal="true"], [role="menu"], [data-popup-open]:not([data-popup-preview])',
      );
      if (owner && !owner.contains(editor)) return;
      const end = editor.value.length;
      // Let the visit's listener recognize its own successful focus handoff.
      if (handoff) handoff.current = editor;
      editor.focus();
      if (document.activeElement !== editor) return;
      editor.setSelectionRange(end, end);
      // Effect replay recreates the editor; retain this successful focus handoff.
      focusOnMount.current = editor;
    };
    const inertAncestor = input.current?.closest("[inert]");
    if (inertAncestor) {
      const stopWatching = endOnFocusMove();
      const observer = new MutationObserver(() => {
        if (!inertAncestor.hasAttribute("inert")) {
          observer.disconnect();
          stopWatching();
          focus();
        }
      });
      observer.observe(inertAncestor, {
        attributes: true,
        attributeFilter: ["inert"],
      });
      return () => {
        observer.disconnect();
        stopWatching();
      };
    }
    focus();
  }, [disabled]);
}
