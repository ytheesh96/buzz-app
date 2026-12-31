import {
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { WorkspaceRequestFocus } from "../features/conversation/WorkspacePluginRequests";
import type { ChannelMessage } from "../features/relay/contracts";
import type { PluginManager } from "../plugins/manager";
import type { PluginRequest } from "../plugins/requests";
import { Button } from "../shared/design-system/ui/Button";
import { REQUEST_VERB, RequestReview } from "./AgentPluginRequests";
import styles from "./PluginRequestCard.module.css";

type Authorize = NonNullable<
  Parameters<typeof RequestReview>[0]["authorizeGit"]
>;
const DONE: Record<PluginRequest["action"], string> = {
  install: "Installed",
  update: "Updated",
  enable: "Enabled",
  remove: "Deleted",
};

/** An agent's plugin request, in the conversation it asked from. The owner
 * reviews it here when this device holds the request; elsewhere, or after the
 * app restarts, the message is all that is left of it. */
export function PluginRequestCard({
  message,
  plugins,
  authorizeGit,
  holdReview,
}: {
  message: ChannelMessage;
  plugins: PluginManager;
  authorizeGit?: Authorize | undefined;
  holdReview?: (() => () => void) | undefined;
}) {
  const { requests } = plugins;
  const id = message.pluginRequest?.id ?? "";
  const waiting = useSyncExternalStore(requests.subscribe, () =>
    requests.pending().find((item) => item.id === id),
  );
  const decided = useSyncExternalStore(requests.subscribe, () =>
    requests.decided(id),
  );
  const { configuration, busy } = useSyncExternalStore(
    plugins.subscribe,
    plugins.snapshot,
  );
  // Held, not looked up, so settling the request never remounts the review.
  const [reviewing, setReviewing] = useState<PluginRequest>();
  const trigger = useRef<HTMLElement | null>(null);
  const outcome = useRef<HTMLSpanElement>(null);
  const declining = useRef(false);
  const workspaceFocus = useContext(WorkspaceRequestFocus);
  // Settling removes the focused button. An open dialog owns focus until it closes.
  useLayoutEffect(() => {
    if (reviewing) return;
    const opener = trigger.current;
    const lost =
      !!opener &&
      !opener.isConnected &&
      document.activeElement === document.body;
    if (!declining.current && !lost) return;
    declining.current = false;
    trigger.current = null;
    (workspaceFocus?.() ?? outcome.current)?.focus();
  });
  // Anyone can write the tag; only the agent that asked can claim the request.
  const request = [waiting, decided].find(
    (item) => item?.requester.pubkey === message.authorId,
  );
  const activeRequest = request && (waiting || reviewing);
  if (workspaceFocus && !activeRequest) return null;
  if (!request)
    return (
      <section aria-label="Plugin request" className={styles.card}>
        <div className={styles.details}>
          <span className={styles.reason}>{message.content}</span>
          <span className="text-secondary">
            No longer available on this device.
          </span>
        </div>
      </section>
    );
  const name = request.pluginName;
  const rememberFocus = workspaceFocus
    ? (event: React.FocusEvent<HTMLButtonElement>) => {
        trigger.current = event.currentTarget;
      }
    : undefined;
  return (
    <>
      <section
        aria-label={`Plugin request: ${name}`}
        className={styles.card}
        data-workspace={workspaceFocus ? "" : undefined}
      >
        <div className={styles.details}>
          <strong>
            {REQUEST_VERB[request.action]} {name}
          </strong>
          <span className={`${styles.reason} text-secondary`}>
            {request.requester.name}: {request.reason}
          </span>
        </div>
        <div className={styles.actions}>
          {waiting ? (
            <>
              <Button
                size="sm"
                onFocus={rememberFocus}
                variant="subtle"
                aria-label={`Decline ${name}`}
                onClick={() => {
                  declining.current = true;
                  requests.settle(waiting.id, "declined");
                }}
              >
                Decline
              </Button>
              <Button
                size="sm"
                onFocus={rememberFocus}
                variant="prominent"
                disabled={busy || configuration.status !== "ready"}
                aria-label={`Review ${name}`}
                onClick={(event) => {
                  trigger.current = event.currentTarget;
                  setReviewing(waiting);
                }}
              >
                Review
              </Button>
            </>
          ) : (
            <span
              ref={outcome}
              tabIndex={-1}
              role="status"
              className="text-secondary"
            >
              {decided?.state === "approved"
                ? DONE[request.action]
                : "Declined"}
            </span>
          )}
        </div>
      </section>
      {reviewing && configuration.status === "ready" && (
        <RequestReview
          plugins={plugins}
          catalog={configuration.catalog}
          busy={busy}
          request={reviewing}
          authorizeGit={authorizeGit}
          holdReview={holdReview}
          returnFocus={() => {
            if (!workspaceFocus || requests.pending().includes(reviewing))
              return outcome.current ?? trigger.current;
            // Returning the strip would let Base UI focus its first button.
            if (document.activeElement === document.body)
              workspaceFocus()?.focus();
            return false;
          }}
          onClose={() => setReviewing(undefined)}
        />
      )}
    </>
  );
}
