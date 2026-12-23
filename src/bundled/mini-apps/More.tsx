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
  onCode(): void;
  /** Absent when it can't move to a window now. */
  onWindow?: (() => void) | undefined;
}) {
  return (
    <MenuRoot>
      <MenuTrigger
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
        <MenuItem onClick={onCode}>
          <CodeIcon size={16} aria-hidden="true" />
          {code ? "Hide code" : "View code"}
        </MenuItem>
      </MenuPopup>
    </MenuRoot>
  );
}
