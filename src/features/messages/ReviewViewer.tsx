import {
  useRef,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";
import {
  PanelHeader,
  PanelHeaderLabel,
} from "../../shared/design-system/ui/PanelHeader";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { SidebarIcon } from "../../shared/design-system/icons/index";
import { MediaReviewFrame } from "./MediaReviewFrame";
import { ComposerScopeProvider } from "./composer-overlay";
import styles from "./Messages.module.css";

/** The review viewer's side pane: a compact titled column beside the stage.
 * Closed, it stays mounted but inert, so its drafts and scroll survive. */
export function ReviewAside({
  open,
  label,
  title,
  icon,
  actions,
  children,
  ...rest
}: Omit<ComponentProps<"aside">, "title"> & {
  open: boolean;
  /** The pane's accessible name. */
  label: string;
  title: string;
  icon?: ReactNode;
  /** Shown at the end of the pane's heading, such as a count. */
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <aside
      data-review-chrome=""
      className={styles.mediaReviewConversation}
      inert={!open}
      aria-hidden={!open || undefined}
      aria-label={label}
      {...rest}
    >
      <div className={styles.mediaReviewConversationContent}>
        <div className={styles.mediaReviewThreadHeading}>
          <PanelHeader
            variant="compact"
            title={<PanelHeaderLabel title={title} icon={icon} />}
            actions={actions}
          />
        </div>
        {children}
      </div>
    </aside>
  );
}

/** The header button that shows or hides a `ReviewAside`. `pointer` is true
 * for a pointer click, false for the keyboard. */
export function ReviewAsideToggle({
  open,
  name,
  onToggle,
}: {
  open: boolean;
  /** Lowercase name in the button's label: "Show comments". */
  name: string;
  onToggle(pointer: boolean): void;
}) {
  return (
    <IconButton
      size="compact"
      aria-label={open ? `Hide ${name}` : `Show ${name}`}
      aria-pressed={open}
      onClick={(event) => onToggle(event.detail > 0)}
      icon={<SidebarIcon size={20} />}
    />
  );
}

export type ReviewViewerProps = Readonly<{
  /** Title in the viewer's header. */
  title: string;
  /** The dialog's accessible name; defaults to `title`. */
  label?: string | undefined;
  /** Controls in the header, before the side pane toggle and Close. */
  actions?: ReactNode;
  /** The large dark area. It fills the space beside the side pane. */
  stage: ReactNode;
  /** An optional side pane, such as a conversation with its composer. The
   * caller owns whether it is open; the header gets a toggle for it. */
  aside?:
    | Readonly<{
        title: string;
        icon?: ReactNode;
        /** Shown at the end of the pane's heading, such as a count. */
        actions?: ReactNode;
        open: boolean;
        onOpenChange(open: boolean): void;
        content: ReactNode;
      }>
    | undefined;
  /** Escape, the backdrop and the close button ask the caller to unmount it. */
  onClose(): void;
  /** Gets the focus back instead of its opener, which may be gone by then. */
  restoreFocus?: RefObject<HTMLElement | null> | undefined;
}>;

/** The media review viewer's fullscreen shell with caller-supplied pieces:
 * a header, a stage and an optional side pane. It is a modal: the rest of
 * the app is inert while it is open, and focus returns to its opener. A
 * keydown the stage handles and prevents never reaches the viewer's Escape
 * or Tab handling. */
export function ReviewViewer({
  title,
  label,
  actions,
  stage,
  aside,
  onClose,
  restoreFocus,
}: ReviewViewerProps) {
  const frame = useRef<HTMLElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const open = !!aside?.open;
  // A composer in the side pane is the viewer's own, not the page's behind it.
  return (
    <ComposerScopeProvider local>
      <MediaReviewFrame
        title={title}
        label={label ?? title}
        isVideo={false}
        video={video}
        frame={frame}
        origin={undefined}
        commentsOpen={open}
        close={onClose}
        restoreFocus={restoreFocus}
        actions={
          <>
            {actions}
            {aside && (
              <ReviewAsideToggle
                open={open}
                name={aside.title.toLowerCase()}
                onToggle={() => aside.onOpenChange(!open)}
              />
            )}
          </>
        }
        sidebar={
          aside && (
            <ReviewAside
              open={open}
              label={aside.title}
              title={aside.title}
              icon={aside.icon}
              actions={aside.actions}
            >
              {aside.content}
            </ReviewAside>
          )
        }
      >
        {stage}
      </MediaReviewFrame>
    </ComposerScopeProvider>
  );
}
