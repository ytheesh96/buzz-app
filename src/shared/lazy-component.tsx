import {
  type ComponentType,
  type ReactNode,
  useEffect,
  useReducer,
  useState,
} from "react";
import { CloudOffIcon } from "./design-system/icons";
import { Button } from "./design-system/ui/Button";
import { EmptyState } from "./design-system/ui/EmptyState";

/** A load slower than this says so; a faster one only appears. */
const SLOW_MS = 400;

/** What shows in place of a component whose code didn't arrive. */
export function LoadFailed({ retry }: { retry(): void }) {
  return (
    <div role="alert">
      <EmptyState
        icon={<CloudOffIcon size={20} aria-hidden="true" />}
        frame="none"
        title="This didn’t load"
        description="Try again. If Buzz was just updated, reload it."
        action={
          <>
            <Button variant="outline" size="sm" onClick={retry}>
              Try again
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => window.location.reload()}
            >
              Reload Buzz
            </Button>
          </>
        }
      />
    </div>
  );
}

/**
 * A component whose code loads when it first renders. Unlike `React.lazy`, a
 * failed load stays inside it and can be retried, and once loaded it renders
 * at once. `inline: false` keeps a dialog's slow load quiet, since there is
 * nowhere to show it.
 */
export function lazyComponent<P extends object>(
  load: () => Promise<ComponentType<P>>,
  {
    inline = true,
    failed = (retry) => <LoadFailed retry={retry} />,
  }: {
    inline?: boolean;
    failed?: (retry: () => void, props: P) => ReactNode;
  } = {},
): (props: P) => ReactNode {
  let Loaded: ComponentType<P> | undefined;
  return function LazyComponent(props: P) {
    const [attempt, retry] = useReducer((count: number) => count + 1, 0);
    const [state, setState] = useState<
      "loading" | "slow" | "failed" | "loaded"
    >("loading");
    // biome-ignore lint/correctness/useExhaustiveDependencies: each retry loads again.
    useEffect(() => {
      if (Loaded) return;
      let live = true;
      setState("loading");
      const timer = setTimeout(() => setState("slow"), SLOW_MS);
      load()
        .then(
          (component) => {
            Loaded = component;
            return "loaded" as const;
          },
          (reason) => {
            console.error("A part of Buzz didn’t load", reason);
            return "failed" as const;
          },
        )
        .then((next) => {
          clearTimeout(timer);
          if (live) setState(next);
        });
      return () => {
        live = false;
        clearTimeout(timer);
      };
    }, [attempt]);
    if (Loaded) return <Loaded {...props} />;
    if (state === "failed") return failed(retry, props);
    if (state === "slow" && inline)
      return (
        <p role="status" className="notice">
          Loading…
        </p>
      );
    return null;
  };
}
