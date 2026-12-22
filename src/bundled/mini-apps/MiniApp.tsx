import { useContext, useEffect, useRef, useSyncExternalStore } from "react";
import { LinkMessageIdContext } from "../../features/conversation/LinkLabelContext";
import type { RelayData } from "../../features/relay/service";
import { PlayIcon, StopIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { pageTitle, tooLarge } from "./document";
import { followMessage } from "./message";
import styles from "./MiniApp.module.css";
import { run, snapshot, stopRunning, subscribe } from "./runner";

/** A `mini-app` block: what it is, its code, and Run. The page never draws
 * here; it runs in a native window that Buzz labels. */
export function MiniApp({ code, relay }: { code: string; relay: RelayData }) {
  const card = useRef<HTMLDivElement>(null);
  const messageId = useContext(LinkMessageIdContext);
  /** Ends an app that has no message, such as one in a canvas, with its card. */
  const left = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => left.current?.(), []);
  const { available, running, note } = useSyncExternalStore(
    subscribe,
    snapshot,
    snapshot,
  );
  const active = running?.code === code;
  const large = tooLarge(code);
  const status = large
    ? "Too large to run (64 KB at most)."
    : available === false
      ? "Mini apps can't run here. This is its code."
      : note?.code === code
        ? note.text
        : active
          ? "Running in its own window."
          : "Runs in its own window, with no internet and no access to Buzz.";
  return (
    <div ref={card} className={styles.card}>
      <div className={styles.title}>{pageTitle(code)}</div>
      <div className={styles.status} role="status">
        {status}
      </div>
      {available && !large && (
        <div>
          {active ? (
            <Button size="sm" onClick={stopRunning}>
              <StopIcon size={16} aria-hidden="true" /> Stop
            </Button>
          ) : (
            <Button
              size="sm"
              onClick={() =>
                card.current &&
                void run(code, card.current, (gone) => {
                  if (messageId) return followMessage(relay, messageId, gone);
                  left.current = gone;
                  return () => {
                    left.current = undefined;
                  };
                })
              }
            >
              <PlayIcon size={16} aria-hidden="true" /> Run
            </Button>
          )}
        </div>
      )}
      <details className={styles.details} open={available === false}>
        <summary>Code</summary>
        <div className={styles.source}>{code}</div>
      </details>
    </div>
  );
}
