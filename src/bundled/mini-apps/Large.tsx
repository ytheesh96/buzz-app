import { useCallback, useState, useSyncExternalStore } from "react";
import { ReviewViewer } from "../../features/messages/ReviewViewer";
import { CodeIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { AppPlace, type MakeView } from "./AppPlace";
import { pageTitle } from "./document";
import styles from "./MiniApp.module.css";
import { More } from "./More";
import { STUCK } from "./native";
import {
  attach,
  closeLarge,
  openWindow,
  type Running,
  snapshot,
  stopRunning,
  subscribe,
} from "./runner";
import { Source } from "./Source";

/** The app that is open large, over all of Buzz. It isn't drawn by its message:
 * the list may drop that row meanwhile. */
export function Large() {
  const { running } = useSyncExternalStore(subscribe, snapshot, snapshot);
  const app = running.find(({ large }) => large);
  return app ? <Viewer key={app.key} app={app} /> : null;
}

/** Buzz's shared viewer around it, so the header and the edge are Buzz's. */
function Viewer({ app }: { app: Running }) {
  const { key, code, large, stuck } = app;
  const [open, setOpen] = useState(false);
  const place = useCallback((make: MakeView) => attach(key, make), [key]);
  return (
    <ReviewViewer
      title={pageTitle(code)}
      onClose={() => closeLarge(key)}
      actions={
        <>
          <span className={styles.from}>
            {stuck ? (
              <span role="status">{STUCK}</span>
            ) : (
              <>
                Mini app from <bdi>{large?.from}</bdi>
              </>
            )}
          </span>
          <Button size="sm" onClick={() => stopRunning(key)}>
            Stop
          </Button>
          <More
            code={open}
            onCode={() => setOpen(!open)}
            onWindow={() => {
              closeLarge(key);
              if (large) void openWindow(key, large);
            }}
          />
        </>
      }
      stage={
        <div className={styles.stage}>
          <AppPlace attach={place} viewer />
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
