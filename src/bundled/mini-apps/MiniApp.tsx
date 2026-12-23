import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useSyncExternalStore } from "react";
import { LinkMessageIdContext } from "../../features/conversation/LinkLabelContext";
import type { RelayData } from "../../features/relay/service";
import {
  ArrowsOutIcon,
  PlayFilledIcon,
  StopIcon,
} from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { AppPlace, type MakeView } from "./AppPlace";
import * as autostart from "./autostart";
import { Cover } from "./Cover";
import { pageTitle, tooLarge } from "./document";
import { useLook } from "./look";
import { author, followMessage } from "./message";
import styles from "./MiniApp.module.css";
import { More } from "./More";
import { STUCK } from "./native";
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
  openLarge,
  openWindow,
  painted,
  run,
  showSource,
  snapshot,
  stillOf,
  stopRunning,
  subscribe,
  TOO_LATE,
} from "./runner";

const REFUSED = {
  system: "Mini apps don’t run on this computer yet.",
  sealing: "This computer can’t run mini apps safely.",
};

/** Why an app of the reader's own agent waits. */
const WAITS = {
  soon: "Starting…",
  full: "Three apps are already running. Stop one first.",
  memory: "This computer is low on memory.",
};
const SAFE = "It can’t go online or see anything in Buzz.";

/** A `mini-app` block: only the running app, in a frame of Buzz's. Its buttons
 * (`.edge`) come up on the frame's lower edge, partly outside the picture, where
 * the page can't draw. The page draws only in its picture (`AppPlace`). An app
 * by one of the reader's own agents starts when it comes into view
 * (`autostart.ts`); any other has a cover with Run first. */
export function MiniApp({ code, relay }: { code: string; relay: RelayData }) {
  const block = useRef<HTMLDivElement>(null);
  const messageId = useContext(LinkMessageIdContext);
  const own = useId();
  const home = messageId ?? own;
  const mine = (it: { home: string; code: string }) =>
    it.home === home && it.code === code;
  /** Hover doesn't bring the buttons up for a finger. */
  const [touched, setTouched] = useState(false);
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
  const who = () =>
    (messageId && author(relay, messageId)) || {
      from: "a page in Buzz",
      picture: null,
    };
  const more = (onWindow?: () => void) => (
    <More
      onCode={(opener) => showSource({ code, from: who().from, opener })}
      onWindow={onWindow}
    />
  );
  const why = large
    ? "This one is too large to run."
    : refusal && REFUSED[refusal];
  if (why)
    return (
      <div ref={placed} className={styles.block}>
        <div className={`${styles.frame} ${styles.refused}`}>
          <div className={styles.words}>
            {title}
            <div className={styles.note}>{why}</div>
          </div>
          {more()}
        </div>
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
  const ready = active?.ready;
  const starting = active ? !ready : expected && !late;
  const canRun = !active && !starting && (refusal === null || late);
  const picture = lastPicture(home, code);
  // The room it will take, so nothing moves when it starts. The same code may
  // run in another message meanwhile, and that shouldn't move this one.
  if (active || picture) height.current = heightOf(code) ?? height.current;
  const room =
    active?.height ??
    height.current ??
    ((ours || unsure) && !quoted ? HEIGHT.first : undefined);
  const gone = active?.away || active?.large;
  const here = ready && !gone;
  const still =
    active && (active.large || active.returning)
      ? stillOf(active.key)
      : undefined;
  /** What Buzz says in its place, under the title. */
  const words = active?.away
    ? "Open in a separate window"
    : (notes.find(mine)?.text ??
      (late ? TOO_LATE : undefined) ??
      (starting || waits
        ? WAITS[active ? "soon" : turn]
        : halted
          ? "Stopped"
          : SAFE));
  return (
    <div
      ref={placed}
      className={styles.block}
      data-touched={touched || undefined}
      onPointerDownCapture={({ pointerType }) =>
        setTouched(pointerType === "touch")
      }
    >
      <div
        className={styles.frame}
        style={room === undefined ? undefined : { minHeight: room }}
      >
        {active?.started && !gone && (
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
        {still ? (
          <Still key="still" picture={still} />
        ) : here ? (
          active.returning &&
          picture && <img className={styles.still} src={picture} alt="" />
        ) : (
          <div className={styles.poster} data-plain={active?.large && ""}>
            {picture ? (
              <img className={styles.still} src={picture} alt="" />
            ) : (
              <Cover code={code} />
            )}
            {!active?.large && (
              <>
                <div className={styles.words}>
                  {title}
                  <div className={styles.note} role="status">
                    {words}
                  </div>
                </div>
                <div className={styles.go}>
                  {canRun && (
                    <Button
                      size="md"
                      variant="primary"
                      onClick={() => begin.current?.(false)}
                    >
                      <PlayFilledIcon size={14} aria-hidden="true" /> Run
                    </Button>
                  )}
                  {active?.away && (
                    <Button
                      size="md"
                      variant="primary"
                      onClick={() => bringBack(active.key)}
                    >
                      Bring back
                    </Button>
                  )}
                  {(!active || active.away) && more()}
                </div>
              </>
            )}
          </div>
        )}
      </div>
      {active && !active.away && (
        <div className={styles.edge}>
          <div className={styles.tools} data-stuck={active.stuck || undefined}>
            {active.stuck && (
              <span className={styles.note} role="status">
                {STUCK}
              </span>
            )}
            {ready && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => openLarge(active.key, who())}
              >
                <ArrowsOutIcon size={14} aria-hidden="true" />
                <span className={styles.label}>Open large</span>
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => stopRunning(active.key)}
            >
              <StopIcon size={14} aria-hidden="true" />
              <span className={styles.label}>Stop</span>
            </Button>
            {more(ready ? () => void openWindow(active.key, who()) : undefined)}
          </div>
        </div>
      )}
    </div>
  );
}

/** The message's last picture, until the app is drawn there again. */
function Still({ picture }: { picture: HTMLCanvasElement }) {
  const place = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => place.current?.replaceChildren(picture), [picture]);
  return <div ref={place} className={styles.kept} aria-hidden="true" />;
}
