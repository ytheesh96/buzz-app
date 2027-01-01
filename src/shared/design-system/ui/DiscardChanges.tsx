import {
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
  type RefObject,
} from "react";
import { AlertDialog } from "./AlertDialog";
import { Button } from "./Button";

const DISCARD_TITLE = "Discard changes?";

function DiscardActions({
  keepRef,
  onKeep,
  onDiscard,
}: {
  keepRef?: Ref<HTMLButtonElement>;
  onKeep(): void;
  onDiscard(): void;
}) {
  return (
    <>
      <Button ref={keepRef} onClick={onKeep}>
        Keep editing
      </Button>
      <Button variant="destructive" onClick={onDiscard}>
        Discard changes
      </Button>
    </>
  );
}

/** Separate alert-dialog confirmation before dropping unsaved edits. */
export function DiscardChanges({
  description,
  onKeep,
  onDiscard,
}: {
  description: string;
  onKeep(): void;
  onDiscard(): void;
}) {
  return (
    <AlertDialog
      title={DISCARD_TITLE}
      description={description}
      onClose={onKeep}
      actions={<DiscardActions onKeep={onKeep} onDiscard={onDiscard} />}
    />
  );
}

/**
 * In-place "Discard changes?" step for a stepped `Dialog`.
 *
 * Moves focus to "Keep editing" when entering the step and back to
 * `returnFocus` when returning while still open. Spread `dialogProps` last on
 * `<Dialog>` and omit the editing body while `active`.
 */
export function useDiscardStep({
  open = true,
  dirty,
  returnFocus,
  description,
  backLabel,
  onDiscard,
}: {
  /** Keeps focus restoration off while closed and clears confirmation state. */
  open?: boolean;
  /** Whether a dismiss attempt should ask before calling `onDiscard`. */
  dirty: boolean;
  /** Control to focus when returning to editing from the discard step. */
  returnFocus: RefObject<HTMLElement | null>;
  description: string;
  /** Accessible label for the header close button while asking to discard. */
  backLabel: string;
  onDiscard(): void;
}) {
  const [confirming, setConfirming] = useState(false);
  if ((!open || !dirty) && confirming) setConfirming(false);
  const active = open && dirty && confirming;
  const keepEditing = useRef<HTMLButtonElement>(null);
  const previous = useRef(active);
  useLayoutEffect(() => {
    if (open && active !== previous.current)
      (active ? keepEditing.current : returnFocus.current)?.focus();
    previous.current = active;
  }, [open, active, returnFocus]);

  const requestClose = () => {
    if (active) setConfirming(false);
    else if (dirty) setConfirming(true);
    else onDiscard();
  };

  return {
    active,
    requestClose,
    dialogProps: active
      ? {
          step: { key: "discard", scale: 0.95 },
          title: DISCARD_TITLE,
          description,
          closeLabel: backLabel,
          actions: (
            <DiscardActions
              keepRef={keepEditing}
              onKeep={() => setConfirming(false)}
              onDiscard={onDiscard}
            />
          ),
        }
      : undefined,
  };
}
