import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { CodeIcon, XIcon } from "../../shared/design-system/icons";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Button } from "../../shared/design-system/ui/Button";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { useKeyboardFocusVisibility } from "../../shared/design-system/useKeyboardFocusVisibility";
import { AppPlace } from "./AppPlace";
import styles from "./AppWindow.module.css";
import {
  ENDED,
  lineSender,
  listen,
  putBack,
  stopApp,
  type AppEvent,
  type WindowView,
} from "./native";
import { Source } from "./Source";
import type { AppView } from "./view";

type Shown = WindowView & { id: number };

/** Buzz's frame around a mini app in a window of its own. The bar and the edge
 * are Buzz's; the app's picture has only the box below the bar. */
export function AppWindow() {
  useKeyboardFocusVisibility();
  const [shown, setShown] = useState<Shown>();
  const [open, setOpen] = useState(false);
  const [stuck, setStuck] = useState(false);
  const [ended, setEnded] = useState<string>();
  const view = useRef<AppView>(undefined);
  const picture = useRef({ w: 0, h: 0 });
  useEffect(() => {
    const hear = (event: AppEvent) => {
      if (event.kind === "frame" || event.kind === "here")
        picture.current = { w: event.w, h: event.h };
      if (event.kind === "look")
        document.documentElement.dataset.colorMode = event.dark
          ? "dark"
          : "light";
      else if (event.kind === "stuck") setStuck(event.stuck);
      else if (event.kind === "ended")
        setEnded(ENDED[event.why] ?? "It has ended.");
      else view.current?.hear(event);
    };
    void invoke<[number, WindowView]>("mini_app_show", {
      onEvent: listen(hear),
    }).then(
      ([id, view]) => setShown({ ...view, id }),
      () => setEnded("It has ended."),
    );
  }, []);
  const id = shown?.id;
  const attach = useCallback(
    (make: (send: (line: string) => void) => AppView) => {
      if (id === undefined) return;
      const own = make(lineSender(id));
      view.current = own;
      own.resume(picture.current.w, picture.current.h);
      return () => {
        view.current = undefined;
        own.destroy();
      };
    },
    [id],
  );
  return (
    <section className={styles.window} aria-label="Mini app">
      <header className={styles.bar} data-tauri-drag-region="deep">
        {shown && (
          <>
            <Avatar
              src={shown.picture}
              alt=""
              fallback={shown.from}
              size="small"
              shape="squircle"
            />
            <bdi className={styles.title}>{shown.title}</bdi>
            <span className={styles.from}>
              mini app from <bdi>{shown.from}</bdi>
            </span>
          </>
        )}
        <div className={styles.actions}>
          {shown && (
            <IconButton
              aria-label="View code"
              title="View code"
              aria-pressed={open}
              icon={<CodeIcon size={16} />}
              onClick={() => setOpen(!open)}
            />
          )}
          {shown && !ended && (
            <Button size="sm" variant="ghost" onClick={() => putBack(shown.id)}>
              Put back
            </Button>
          )}
          <IconButton
            aria-label={ended ? "Close" : "Stop and close"}
            title={ended ? "Close" : "Stop and close"}
            icon={<XIcon size={16} />}
            onClick={() => stopApp(id ?? null)}
          />
        </div>
      </header>
      {stuck && !ended && (
        <div className={styles.stuck} role="status">
          Not responding. Closing this window ends it.
        </div>
      )}
      <div className={styles.app}>
        {ended && (
          <div className={styles.ended} role="status">
            {ended}
          </div>
        )}
        {shown && !ended && <AppPlace attach={attach} />}
        {shown && open && (
          <div className={styles.code}>
            <Source code={shown.code} />
          </div>
        )}
      </div>
    </section>
  );
}
