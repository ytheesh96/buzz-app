import { useContext, useEffect, useId, useRef, useState } from "react";
import { useSyncExternalStore } from "react";
import { LinkMessageIdContext } from "../../features/conversation/LinkLabelContext";
import type { RelayData } from "../../features/relay/service";
import {
  ArrowSquareOutIcon,
  CodeIcon,
  PlayFilledIcon,
  StopIcon,
} from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { AppPlace } from "./AppPlace";
import { Cover } from "./Cover";
import { pageTitle, tooLarge } from "./document";
import { useLook } from "./look";
import { author, followMessage } from "./message";
import styles from "./MiniApp.module.css";
import { SEALED, STUCK } from "./native";
import {
  attach,
  bringBack,
  changeLook,
  openWindow,
  painted,
  run,
  snapshot,
  stopRunning,
  subscribe,
} from "./runner";
import { Source } from "./Source";

const REFUSED = {
  system:
    "Mini apps run in Buzz for Linux so far, so this shows the app's code.",
  sealing:
    "This computer can't seal a mini app off, so Buzz won't run it. This is its code.",
};

/** A `mini-app` block: a cover, then the running app, with Buzz's own line
 * below. The page draws only in its picture (`AppPlace`). */
export function MiniApp({ code, relay }: { code: string; relay: RelayData }) {
  const block = useRef<HTMLDivElement>(null);
  const messageId = useContext(LinkMessageIdContext);
  const own = useId();
  const home = messageId ?? own;
  const mine = (it?: { home: string; code: string }) =>
    it?.home === home && it.code === code;
  const [open, setOpen] = useState(false);
  const look = useLook();
  /** Ends an app that has no message, such as one in a canvas, with its card. */
  const left = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => left.current?.(), []);
  const { refusal, running, note } = useSyncExternalStore(
    subscribe,
    snapshot,
    snapshot,
  );
  const active = mine(running) ? running : undefined;
  useEffect(() => {
    if (active?.id !== undefined && block.current)
      changeLook(block.current, look);
  }, [active?.id, look]);
  const title = <bdi className={styles.title}>{pageTitle(code)}</bdi>;
  const why = tooLarge(code)
    ? "This is too large to run (64 KB at most). This is its code."
    : refusal && REFUSED[refusal];
  if (why)
    return (
      <div className={styles.block}>
        <div className={styles.refused}>
          {title}
          <div className={styles.note}>{why}</div>
        </div>
        <Source code={code} />
      </div>
    );

  const start = () => {
    if (!block.current) return;
    void run(home, code, block.current, look, (gone) => {
      if (messageId) return followMessage(relay, messageId, code, gone);
      left.current = gone;
      return () => {
        left.current = undefined;
      };
    });
  };
  const float = () => {
    if (!block.current) return;
    void openWindow(
      block.current,
      (messageId && author(relay, messageId)) || {
        from: "a page in Buzz",
        picture: null,
      },
    );
  };
  const ready = active?.ready;
  return (
    <div ref={block} className={styles.block}>
      {active?.away ? (
        <div className={styles.away}>
          <span className={styles.note}>{title} is open in its own window</span>
          <Button size="sm" onClick={bringBack}>
            Bring back
          </Button>
        </div>
      ) : (
        <>
          {active?.id !== undefined && (
            <div
              className={styles.app}
              data-ready={ready || undefined}
              style={{ height: active.height }}
            >
              <AppPlace attach={attach} painted={painted} />
            </div>
          )}
          {ready ? (
            <div className={styles.foot}>
              <span
                className={styles.note}
                role="status"
                data-stuck={active.stuck || undefined}
              >
                {active.stuck ? STUCK : SEALED}
              </span>
              <div className={styles.actions}>
                <IconButton
                  aria-label="View code"
                  title="View code"
                  aria-pressed={open}
                  icon={<CodeIcon size={16} />}
                  onClick={() => setOpen(!open)}
                />
                <IconButton
                  aria-label="Stop"
                  title="Stop"
                  icon={<StopIcon size={16} />}
                  onClick={stopRunning}
                />
                <IconButton
                  aria-label="Open in a window"
                  title="Open in a window"
                  icon={<ArrowSquareOutIcon size={16} />}
                  onClick={float}
                />
              </div>
            </div>
          ) : (
            <div className={styles.poster}>
              <Cover code={code} />
              <div className={styles.words}>
                {title}
                <div className={styles.note} role="status">
                  {note && mine(note)
                    ? note.text
                    : "Interactive. Runs sealed off: no internet, no access to Buzz."}
                </div>
              </div>
              <div className={styles.go}>
                {active ? (
                  <Button size="md" onClick={stopRunning}>
                    <StopIcon size={14} aria-hidden="true" /> Stop
                  </Button>
                ) : (
                  refusal === null && (
                    <Button size="md" variant="primary" onClick={start}>
                      <PlayFilledIcon size={14} aria-hidden="true" /> Run
                    </Button>
                  )
                )}
                <Button
                  size="md"
                  variant="ghost"
                  aria-expanded={open}
                  onClick={() => setOpen(!open)}
                >
                  {open ? "Hide code" : "View code"}
                </Button>
              </div>
            </div>
          )}
        </>
      )}
      {open && <Source code={code} />}
    </div>
  );
}
