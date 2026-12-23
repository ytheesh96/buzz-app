import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ReviewViewer } from "../../features/messages/ReviewViewer";
import { CodeIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { AppPlace, type MakeView } from "./AppPlace";
import { pageTitle } from "./document";
import { useLook } from "./look";
import styles from "./MiniApp.module.css";
import { More } from "./More";
import { STUCK } from "./native";
import {
  attach,
  changeLook,
  closeLarge,
  closeOver,
  hideSource,
  openWindow,
  type Running,
  type Source as Shown,
  snapshot,
  stopRunning,
  subscribe,
} from "./runner";
import { Source } from "./Source";

/** The app that is open large, over all of Buzz. It isn't drawn by its message:
 * the list may drop that row meanwhile. When it ends by itself, the viewer stays
 * and says why. */
export function Large() {
  const { running, over, source } = useSyncExternalStore(
    subscribe,
    snapshot,
    snapshot,
  );
  const app = running.find(({ large }) => large) ?? over?.app;
  if (source) return <Code {...source} />;
  return app ? (
    <Viewer
      key={app.key}
      app={app}
      why={app === over?.app ? over.why : undefined}
    />
  ) : null;
}

const mode = () =>
  document.documentElement.dataset.colorMode === "dark" ? "dark" : "light";

/** The code alone. The app, if it runs, goes on in its message. */
function Code({ code, from, opener }: Shown) {
  useLook();
  const title = pageTitle(code);
  return (
    <ReviewViewer
      title={title}
      label={`Code of ${title}`}
      onClose={hideSource}
      restoreFocus={opener}
      actions={
        <span className={styles.from} title={`Code of a mini app from ${from}`}>
          Mini app from <bdi>{from}</bdi>
        </span>
      }
      stage={
        <div
          className={`${styles.stage} ${styles.sheet} ${mode()}`}
          data-color-mode={mode()}
        >
          <Source code={code} />
        </div>
      }
    />
  );
}

/** Buzz's shared viewer around it, so the header and the edge are Buzz's. */
function Viewer({ app, why }: { app: Running; why: string | undefined }) {
  const { key, code, large, stuck } = app;
  const [open, setOpen] = useState(false);
  const place = useCallback((make: MakeView) => attach(key, make), [key]);
  const look = useLook();
  // Its message does this too, but may have left the list. The stage is always
  // dark, so Buzz's look is read from the page.
  useEffect(() => changeLook(key, document.body, look), [key, look]);
  const words = useRef<HTMLDivElement>(null);
  // Not on a button: the reader may still be pressing keys meant for the app.
  useEffect(() => {
    if (why) words.current?.focus({ preventScroll: true });
  }, [why]);
  const from = `Mini app from ${large?.from}`;
  return (
    <ReviewViewer
      title={pageTitle(code)}
      onClose={() => (why ? closeOver() : closeLarge(key))}
      actions={
        <>
          <span className={styles.from} title={from}>
            {stuck && !why ? (
              <span role="status">{STUCK}</span>
            ) : (
              <>
                Mini app from <bdi>{large?.from}</bdi>
              </>
            )}
          </span>
          {!why && (
            <Button size="sm" onClick={() => stopRunning(key)}>
              Stop
            </Button>
          )}
          <More
            code={open}
            onCode={() => setOpen(!open)}
            onWindow={
              why
                ? undefined
                : () => {
                    closeLarge(key);
                    if (large) void openWindow(key, large);
                  }
            }
          />
        </>
      }
      stage={
        <div className={styles.stage}>
          {why ? (
            <div
              ref={words}
              className={`${styles.over} ${styles.sheet} ${mode()}`}
              // The stage is dark for pictures. This is Buzz's own surface.
              data-color-mode={mode()}
              role="status"
              tabIndex={-1}
            >
              {why}
            </div>
          ) : (
            <AppPlace attach={place} viewer />
          )}
        </div>
      }
      aside={
        open
          ? {
              title: "Code",
              icon: <CodeIcon size={20} />,
              open,
              onOpenChange: setOpen,
              content: <Source code={code} />,
            }
          : undefined
      }
    />
  );
}
