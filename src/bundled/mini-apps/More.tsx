import { useRef, type RefObject } from "react";
import {
  ArrowSquareOutIcon,
  CodeIcon,
  DotsThreeIcon,
} from "../../shared/design-system/icons";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";

/** What few readers need of an app, behind one quiet button. */
export function More({
  code = false,
  onCode,
  onWindow,
}: {
  /** Its code is shown. */
  code?: boolean;
  /** `trigger` is the button, for the focus to go back to: by then the menu's
   * item is gone. */
  onCode(trigger: RefObject<HTMLElement | null>): void;
  /** Absent when it can't move to a window now. */
  onWindow?: (() => void) | undefined;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <MenuRoot>
      <MenuTrigger
        ref={trigger}
        render={
          <IconButton
            size="compact"
            aria-label="More"
            title="More"
            icon={<DotsThreeIcon size={18} aria-hidden="true" />}
          />
        }
      />
      <MenuPopup align="end" size="compact">
        {onWindow && (
          <MenuItem onClick={onWindow}>
            <ArrowSquareOutIcon size={16} aria-hidden="true" />
            Open in separate window
          </MenuItem>
        )}
        <MenuItem onClick={() => onCode(trigger)}>
          <CodeIcon size={16} aria-hidden="true" />
          {code ? "Hide code" : "View code"}
        </MenuItem>
      </MenuPopup>
    </MenuRoot>
  );
}
