import { useEffect, useState } from "react";
import type {
  ContributionReader,
  LinkPreviewRenderer,
  LinkPreviewSettings,
} from "../conversation/contracts";
import {
  type LinkDismissal,
  LinkDismissContext,
} from "../conversation/LinkLabelContext";
import { angleLinkEdit, linkAt } from "./link-forms";
import { LinkPreviews } from "./LinkPreviews";
import { httpsUrl, previewCards } from "./preview-links";
import styles from "./ComposerLinkPreviews.module.css";

/** Previews wait for typing to pause, so a half-typed address is never read. */
export const SETTLE_MS = 600;

type Edit = Readonly<{ start: number; end: number; text: string }>;

/** The cards a draft's links will get once sent, from renderers that set
 * `drafts`. A card's dismiss rewrites its link to `<url>` in the draft, so the
 * message goes out asking for no preview and no reader ever sees one. */
export function ComposerLinkPreviews({
  text,
  current,
  registry,
  settings,
  onOpenLink,
  replace,
}: {
  text: string;
  /** The draft now, which may have moved on since `text` settled. */
  current(): string;
  registry: ContributionReader<LinkPreviewRenderer> | undefined;
  settings?: LinkPreviewSettings | undefined;
  onOpenLink(url: string): boolean;
  /** Applies one edit to the draft in place; false when it could not. */
  replace(edit: Edit): boolean;
}) {
  const linked = /https:\/\//i.test(text);
  const [settled, setSettled] = useState(linked ? text : "");
  // A draft without links has nothing to wait for, and a link typed later
  // must not briefly show the cards of one deleted earlier.
  if (!linked && settled) setSettled("");
  useEffect(() => {
    if (!linked || text === settled) return;
    const timer = setTimeout(() => setSettled(text), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [linked, text, settled]);
  if (!registry || !linked || !settled) return null;
  const dismiss = async (link: LinkDismissal) => {
    const target =
      "at" in link
        ? linkAt(settled, link.at, (url) => httpsUrl(url) === link.url)
        : link;
    const latest = current();
    const edit = target && angleLinkEdit(latest, target);
    if (!edit || !replace(edit))
      throw new Error("This link can’t be changed here.");
    setSettled(
      `${latest.slice(0, edit.start)}${edit.text}${latest.slice(edit.end)}`,
    );
  };
  return (
    <LinkDismissContext.Provider value={dismiss}>
      <LinkPreviews
        links={previewCards(settled)}
        registry={registry}
        settings={settings}
        onOpenLink={onOpenLink}
        className={styles.previews}
      />
    </LinkDismissContext.Provider>
  );
}
