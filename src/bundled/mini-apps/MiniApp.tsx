import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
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
import { AppPlace, type MakeView } from "./AppPlace";
import * as autostart from "./autostart";
import { Cover } from "./Cover";
import { pageTitle, tooLarge } from "./document";
import { useLook } from "./look";
import { author, followMessage } from "./message";
import styles from "./MiniApp.module.css";
import { SEALED, STUCK } from "./native";
import { useOwn } from "./own";
import { heightOf, isHalted, subscribe as onHalt } from "./remembered";
import {
  attach,
  bringBack,
  changeLook,
  type Follow,
  HEIGHT,
  LATE,
  lastPicture,
  openWindow,
  painted,
  run,
  snapshot,
  stopRunning,
  subscribe,
  TOO_LATE,
} from "./runner";
import { Source } from "./Source";

const REFUSED = {
  system:
    "Mini apps run in Buzz for Linux so far, so this shows the app's code.",
  sealing:
    "This computer can't seal a mini app off, so Buzz won't run it. This is its code.",
};

/** Why an app of the reader's own agent waits. */
const WAITS = {
  soon: "Starting…",
  full: "Three apps run at once, and none of them can make room yet.",
  memory: "Didn't start by itself: this computer is low on memory.",
};
/** Buzz's line below the app, as high as `.foot`. */
const FOOT = 38;

/** A `mini-app` block: the running app, with Buzz's own line below. The page
 * draws only in its picture (`AppPlace`). An app by one of the reader's own
 * agents starts when it comes into view (`autostart.ts`); any other has a cover
 * with Run first. */
export function MiniApp({ code, relay }: { code: string; relay: RelayData }) {
  const block = useRef<HTMLDivElement>(null);
  const messageId = useContext(LinkMessageIdContext);
  const own = useId();
  const home = messageId ?? own;
  const mine = (it: { home: string; code: string }) =>
    it.home === home && it.code === code;
  const [open, setOpen] = useState(false);
  const look = useLook();
  /** Ends an app that has no message, such as one in a canvas, with its card. */
  const left = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => left.current?.(), []);
  const { refusal, running, notes } = useSyncExternalStore(
    subscribe,
    snapshot,
    snapshot,
  );
  const active = running.find(mine);
  const key = active?.key;
  const place = useCallback(
    (make: MakeView) => (key === undefined ? undefined : attach(key, make)),
    [key],
  );
  const { own: ours, unsure } = useOwn(relay, messageId);
  const turn = useSyncExternalStore(autostart.subscribe, autostart.snapshot);
  // What an agent quotes is someone else's. Asked of every block this draws, and
  // until one has answered, the app waits for Run.
  const [quoted, setQuoted] = useState<boolean>();
  const placed = useCallback((node: HTMLDivElement | null) => {
    block.current = node;
    setQuoted(node ? !!node.closest("blockquote") : undefined);
  }, []);
  const height = useRef(heightOf(code));
  const large = tooLarge(code);
  // Effects depend on it, so it is read through a hook (`own.ts`).
  const halted = useSyncExternalStore(onHalt, () => isHalted(home));
  const alone = ours && quoted === false && !large && !refusal && !halted;
  const waits = alone && refusal === null && !active;
  const begin = useRef<(alone: boolean) => void>(undefined);
  useEffect(() => {
    if (waits && block.current)
      return autostart.whenSeen(block.current, () => begin.current?.(true));
  }, [waits]);
  // Whatever keeps it from starting, the reader isn't left with "Starting…". So
  // this doesn't ask `sight`, which may be what keeps it.
  const [late, setLate] = useState(false);
  const expected = alone && !active && turn === "soon";
  useEffect(() => {
    if (!expected) return;
    let left = LATE / 1000;
    const clock = setInterval(() => {
      const box = block.current?.getBoundingClientRect();
      if (box && box.bottom > 0 && box.top < innerHeight && --left <= 0)
        setLate(true);
    }, 1000);
    return () => {
      clearInterval(clock);
      setLate(false);
    };
  }, [expected]);
  useEffect(() => {
    if (key !== undefined && active?.started && block.current)
      changeLook(key, block.current, look);
  }, [key, active?.started, look]);
  const title = <bdi className={styles.title}>{pageTitle(code)}</bdi>;
  const why = large
    ? "This is too large to run (64 KB at most). This is its code."
    : refusal && REFUSED[refusal];
  if (why)
    return (
      <div ref={placed} className={styles.block}>
        <div className={styles.refused}>
          {title}
          <div className={styles.note}>{why}</div>
        </div>
        <Source code={code} />
      </div>
    );

  begin.current = (alone) => {
    if (!block.current) return;
    const follow: Follow = (gone) => {
      if (messageId) return followMessage(relay, messageId, code, gone);
      left.current = () => gone();
      return () => {
        left.current = undefined;
      };
    };
    void run(home, code, block.current, look, follow, alone);
  };
  const float = () => {
    if (!block.current || key === undefined) return;
    void openWindow(
      key,
      block.current,
      (messageId && author(relay, messageId)) || {
        from: "a page in Buzz",
        picture: null,
      },
    );
  };
  const stop = () => key !== undefined && stopRunning(key);
  const ready = active?.ready;
  const starting = active ? active.alone && !ready : expected && !late;
  const canRun = !active && !starting && (refusal === null || late);
  const picture = lastPicture(home, code);
  // The room it will take, so nothing moves when it starts. The same code may
  // run in another message meanwhile, and that shouldn't move this one.
  if (active || picture) height.current = heightOf(code) ?? height.current;
  const known = height.current;
  const room =
    known ?? ((ours || unsure) && !quoted ? HEIGHT.first : undefined);
  const ended = notes.find(mine)?.text;
  const waiting =
    ended ??
    (late ? TOO_LATE : undefined) ??
    (waits || starting
      ? WAITS[active ? "soon" : turn]
      : "Runs sealed off: no internet, no access to Buzz");
  const viewCode = (
    <IconButton
      aria-label="View code"
      title="View code"
      aria-pressed={open}
      icon={<CodeIcon size={16} />}
      onClick={() => setOpen(!open)}
    />
  );
  return (
    <div ref={placed} className={styles.block}>
      {active?.away ? (
        <div className={styles.away}>
          <span className={styles.note}>{title} is open in its own window</span>
          <Button size="sm" onClick={() => key !== undefined && bringBack(key)}>
            Bring back
          </Button>
        </div>
      ) : (
        <>
          {active?.started && (
            <div
              className={styles.app}
              data-ready={ready || undefined}
              style={{ height: active.height }}
            >
              <AppPlace
                attach={place}
                painted={(height) => painted(active.key, height)}
              />
            </div>
          )}
          {ready || starting || picture ? (
            <>
              {!ready && (
                <div
                  className={styles.still}
                  style={{ height: room ?? HEIGHT.first }}
                >
                  {picture ? <img src={picture} alt="" /> : title}
                </div>
              )}
              <div className={styles.foot}>
                <span
                  className={styles.note}
                  role={starting ? undefined : "status"}
                  data-stuck={active?.stuck || undefined}
                >
                  {ready ? (active.stuck ? STUCK : SEALED) : waiting}
                </span>
                <div className={styles.actions}>
                  {canRun && (
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => begin.current?.(false)}
                    >
                      <PlayFilledIcon size={12} aria-hidden="true" /> Run
                    </Button>
                  )}
                  {viewCode}
                  {active && (
                    <IconButton
                      aria-label="Stop"
                      title="Stop"
                      icon={<StopIcon size={16} />}
                      onClick={stop}
                    />
                  )}
                  {ready && (
                    <IconButton
                      aria-label="Open in a window"
                      title="Open in a window"
                      icon={<ArrowSquareOutIcon size={16} />}
                      onClick={float}
                    />
                  )}
                </div>
              </div>
            </>
          ) : (
            <div
              className={styles.poster}
              style={
                room === undefined ? undefined : { minHeight: room + FOOT }
              }
            >
              <Cover code={code} />
              <div className={styles.words}>
                {title}
                <div className={styles.note} role="status">
                  {ended ??
                    (waits || late
                      ? waiting
                      : "Interactive. Runs sealed off: no internet, no access to Buzz.")}
                </div>
              </div>
              <div className={styles.go}>
                {active ? (
                  <Button size="md" onClick={stop}>
                    <StopIcon size={14} aria-hidden="true" /> Stop
                  </Button>
                ) : (
                  canRun && (
                    <Button
                      size="md"
                      variant="primary"
                      onClick={() => begin.current?.(false)}
                    >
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
