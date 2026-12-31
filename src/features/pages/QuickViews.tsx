import { useState, useSyncExternalStore } from "react";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { OwnedContribution } from "../../plugins/OwnedContribution";
import type { Pages } from "./service";

const tallFrame = { height: "stable-tall", bodyLayout: "flex" } as const;
const contentFrame = { height: "content", bodyLayout: "flow" } as const;

/** The open plugin quick view, in the same palette frame as search. A body
 * that fails shows nothing and takes nothing else down. */
export function QuickViews({ pages }: { pages: Pick<Pages, "quickViews"> }) {
  const { quickViews } = pages;
  const open = useSyncExternalStore(quickViews.subscribe, quickViews.open);
  // Kept through the closing fade, so the frame keeps its size and body. A
  // stopped plugin's body still goes at once.
  const [entry, setEntry] = useState(open);
  if (open && open !== entry) setEntry(open);
  return (
    <Dialog
      open={open !== undefined}
      onOpenChange={(next) => {
        if (!next) quickViews.close();
      }}
      onOpenChangeComplete={(next) => {
        if (!next) setEntry(undefined);
      }}
      title={entry?.title ?? ""}
      presentation="search"
      size="wide"
      {...(entry?.height === "content" ? contentFrame : tallFrame)}
      footerGap="none"
      dismissOnOutsideClick
    >
      {entry && quickViews.snapshot().includes(entry) && (
        <OwnedContribution
          key={entry.key}
          entry={entry}
          registry={quickViews}
          fallback={null}
        >
          {({ component: Body }, active) => (
            // A body that keeps close() past an async step must not dismiss
            // a quick view that replaced it.
            // Inert through the closing fade, so a double click acts once.
            <div className="contents" inert={open === undefined}>
              <Body
                close={() => {
                  if (active()) quickViews.close();
                }}
              />
            </div>
          )}
        </OwnedContribution>
      )}
    </Dialog>
  );
}
