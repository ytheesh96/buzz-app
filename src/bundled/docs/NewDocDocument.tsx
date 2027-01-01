import { useEffect, useMemo, useRef, useState } from "react";
import { ARTIFACT_SAVE_LIMIT_ERROR } from "../../features/relay/artifact-event-limits";
import { DotsThreeIcon } from "../../shared/design-system/icons";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { Select } from "../../shared/design-system/ui/Select";
import type { CreatedDoc, DocFocus } from "./DocDocument";
import {
  AUTO_SAVE_IDLE_MS,
  DocEditor,
  type DocEditorHandle,
} from "./DocEditor";
import { DocSaveAction } from "./DocSaveAction";
import { DocTitle } from "./DocTitle";
import { useDocImages } from "./doc-images";
import readerStyles from "./DocsPage.module.css";
import { type Doc, docKey, docTextBytes, MAX_DOC_BYTES } from "./model";
import { DocCreationUnconfirmed, type DocsWorkspace } from "./workspace";

export type NewDraft = {
  id: string;
  title: string;
  markdown: string;
};

/** Creation uses the shared document editor; storage is allocated only after typing. */
export function NewDocDocument({
  workspace,
  initial,
  active,
  headerActionsTarget,
  onDraftChange,
  onCreated,
}: {
  workspace: DocsWorkspace;
  initial: NewDraft;
  active: boolean;
  headerActionsTarget?: HTMLElement | null;
  onDraftChange(draft: NewDraft): void;
  onCreated(created: CreatedDoc): void;
}) {
  const [title, setTitle] = useState(initial.title);
  const [markdown, setMarkdown] = useState(initial.markdown);
  const markdownBytes = useMemo(() => docTextBytes(markdown), [markdown]);
  const overSizeLimit = markdownBytes > MAX_DOC_BYTES;
  const [source, setSource] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [sizeNoticeOpen, setSizeNoticeOpen] = useState(false);
  const [composing, setComposing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [accepted, setAccepted] = useState<{
    doc: Doc;
    editAtStart: number;
  }>();
  const { images, notice, temporarilyShown } = useDocImages({
    session: workspace.session,
    markdown,
    channel: accepted?.doc.channel,
    active,
  });
  const pending = useRef(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const handedOff = useRef(false);
  const titleInput = useRef<HTMLTextAreaElement>(null);
  const [error, setError] = useState("");
  const editor = useRef<DocEditorHandle>(null);
  const lastEditAt = useRef(-Infinity);
  const attempt = useRef<NewDraft | undefined>(undefined);
  const draft = useMemo(
    () => ({ id: initial.id, title, markdown }),
    [initial.id, title, markdown],
  );
  const latest = useRef(draft);
  latest.current = draft;
  const callbacks = useRef({ onDraftChange, onCreated });
  callbacks.current = { onDraftChange, onCreated };
  const dirty = !!(title.trim() || markdown.trim());
  const saved =
    accepted?.doc.title === (title.trim() || "Untitled doc") &&
    accepted.doc.markdown === markdown;
  useEffect(() => {
    if (!dirty && !attempt.current && error === ARTIFACT_SAVE_LIMIT_ERROR)
      setError("");
  }, [dirty, error]);
  useEffect(() => {
    callbacks.current.onDraftChange(draft);
  }, [draft]);
  useEffect(() => {
    if (!active) return;
    const frame = requestAnimationFrame(() => titleInput.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [active]);
  useEffect(() => {
    if (
      !accepted ||
      composing ||
      actionsOpen ||
      linkOpen ||
      sizeNoticeOpen ||
      handedOff.current
    )
      return;
    const { doc, editAtStart } = accepted;
    const handOff = () => {
      handedOff.current = true;
      const nextTitle = title.trim() ? title : "Untitled doc";
      if (nextTitle !== doc.title || markdown !== doc.markdown)
        workspace.drafts.set(docKey(doc), {
          base: doc,
          title: nextTitle,
          markdown,
        });
      const selection = editor.current?.selection();
      const focus: DocFocus | undefined =
        document.activeElement === titleInput.current
          ? {
              target: "title",
              start: titleInput.current?.selectionStart ?? 0,
              end: titleInput.current?.selectionEnd ?? 0,
              source,
            }
          : selection
            ? { target: "body", ...selection }
            : undefined;
      callbacks.current.onCreated({
        doc,
        focus,
        source,
        imagesShown: temporarilyShown,
      });
    };
    // Creation replaces this editor. Wait again if typing resumed in flight.
    const remaining = AUTO_SAVE_IDLE_MS - (Date.now() - lastEditAt.current);
    if (lastEditAt.current === editAtStart || remaining <= 0) return handOff();
    const timer = window.setTimeout(handOff, remaining);
    return () => window.clearTimeout(timer);
  }, [
    accepted,
    actionsOpen,
    composing,
    linkOpen,
    sizeNoticeOpen,
    title,
    markdown,
    source,
    temporarilyShown,
    workspace,
  ]);
  const saveBlockedBySize = overSizeLimit && !attempt.current;
  const save = async () => {
    if (
      pending.current ||
      saveBlockedBySize ||
      accepted ||
      (!dirty && !attempt.current) ||
      composing
    )
      return;
    const controller = new AbortController();
    const editAtStart = lastEditAt.current;
    request.current = controller;
    pending.current = true;
    setBusy(true);
    setError("");
    const proposed = attempt.current ?? {
      ...latest.current,
      title: latest.current.title.trim() || "Untitled doc",
    };
    try {
      const doc = await workspace.create(proposed, controller.signal);
      controller.signal.throwIfAborted();
      setAccepted({ doc, editAtStart });
    } catch (error) {
      if (controller.signal.aborted) return;
      // Keep the original payload only while its receipt is uncertain.
      if (error instanceof DocCreationUnconfirmed) attempt.current = proposed;
      setError(
        error instanceof Error ? error.message : "The doc could not be saved.",
      );
    } finally {
      request.current = null;
      pending.current = false;
      setBusy(false);
    }
  };
  return (
    <DocEditor
      editorRef={editor}
      label="New doc"
      title={title}
      value={markdown}
      markdownBytes={markdownBytes}
      onChange={(next) => {
        lastEditAt.current = Date.now();
        setMarkdown(next);
      }}
      source={source}
      onSourceChange={setSource}
      editing
      active={active}
      dirty={dirty}
      saveError={error}
      autoSave={active && dirty && !accepted && !busy}
      onAutoSave={() => void save()}
      onSave={() => {
        if (error && !saveBlockedBySize) void save();
      }}
      linkOpen={active && linkOpen}
      onLinkOpenChange={setLinkOpen}
      onSizeNoticeOpenChange={setSizeNoticeOpen}
      onComposingChange={(next) => {
        if (!next) lastEditAt.current = Date.now();
        setComposing(next);
      }}
      headerActionsTarget={headerActionsTarget}
      heading={
        <DocTitle
          ref={titleInput}
          placeholder="Untitled doc"
          value={title}
          onValueChange={(next) => {
            lastEditAt.current = Date.now();
            setTitle(next);
          }}
        />
      }
      byline={
        (busy || dirty) && (
          <p className={`${readerStyles.byline} text-caption text-secondary`}>
            <span role="status">
              {busy
                ? "Saving…"
                : overSizeLimit || error
                  ? "Save paused"
                  : saved
                    ? "Saved"
                    : "Unsaved changes"}
            </span>
          </p>
        )
      }
      actions={
        <>
          <Select
            label="Doc mode"
            variant="compact"
            appearance="subtle"
            size="sm"
            value="editing"
            onValueChange={() => {}}
            disabled
            groups={[
              {
                label: "Doc mode",
                options: [{ value: "editing", label: "Editing" }],
              },
            ]}
          />
          <DocSaveAction
            shown={!!error}
            loading={busy}
            disabled={saveBlockedBySize}
            onClick={() => void save()}
          >
            Retry save
          </DocSaveAction>
          <MenuRoot open={actionsOpen} onOpenChange={setActionsOpen}>
            <MenuTrigger
              render={
                <IconButton
                  aria-label="Doc actions"
                  title="Doc actions"
                  icon={<DotsThreeIcon size={16} />}
                />
              }
            />
            <MenuPopup>
              <MenuItem onClick={() => setSource(!source)}>
                {source ? "Formatted text" : "Markdown source"}
              </MenuItem>
            </MenuPopup>
          </MenuRoot>
        </>
      }
      images={images}
      imageNotice={notice}
    />
  );
}
