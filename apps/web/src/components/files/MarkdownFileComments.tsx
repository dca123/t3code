import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useGT } from "gt-react";
import type { ReviewCommentContextRecord } from "@t3tools/contracts/composerContext";
import {
  captureMarkdownFileComment,
  restoreMarkdownFileComment,
  writeMarkdownFileComment,
  type MarkdownFileComment,
} from "@t3tools/shared/markdownFileComments";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";

import { useComposerDraftStore, type ComposerThreadTarget } from "~/composerDraftStore";
import {
  captureRenderedSelection,
  renderedSelectionText,
  resolveRenderedSelection,
} from "~/lib/assistantTextSelection";
import { reviewCommentContextRecord, reviewCommentFromRecord } from "~/lib/composerContextRecords";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionActionPosition,
  type SelectionPoint,
} from "~/lib/selectionActions";
import type { ReviewCommentContext } from "~/reviewCommentContext";
import { AssistantSelectionActions } from "../chat/AssistantSelectionToolbar";
import { selectionCommentCharacter } from "../chat/assistantDraftCitations";
import { selectionCommentPaste, selectionInputIsEditable } from "../chat/composerFocusRedirect";
import { DiffCommentAnnotation } from "../diffs/DiffCommentAnnotation";
import { Button } from "../ui/button";
import { Popover, PopoverPopup } from "../ui/popover";

const CHUNK = "[data-markdown-comment-chunk]";
const HIGHLIGHT = "t3-markdown-file-comment";
const EMPTY_COMMENTS: readonly ReviewCommentContext[] = [];

type Passage = { range: Range; anchor: MarkdownFileComment };

function chunksIn(viewport: HTMLElement) {
  return viewport.querySelectorAll<HTMLElement>(CHUNK);
}

interface RenderedFile {
  readonly text: string;
  /** Where each piece starts in `text`. */
  readonly starts: readonly number[];
}

/**
 * The whole file as shown. Words gives most blocks no source position, so a passage is placed by
 * counting its matches from the top of the file, which takes the text of unmounted pieces too.
 */
function readRenderedFile(
  viewport: HTMLElement,
  pieceCount: number,
  pieceText: (index: number) => string,
): RenderedFile {
  const mounted = new Map<number, string>();
  for (const chunk of chunksIn(viewport)) {
    mounted.set(Number(chunk.dataset.markdownCommentChunk), renderedSelectionText(chunk));
  }
  const starts: number[] = [];
  let text = "";
  for (let index = 0; index < pieceCount; index++) {
    if (index > 0) text += "\n";
    starts.push(text.length);
    text += mounted.get(index) ?? pieceText(index).replaceAll("\0", "\n");
  }
  return { text, starts };
}

export function MarkdownFileComments({
  viewport,
  text,
  pieceCount,
  pieceText,
  cwd,
  path,
  draftTarget,
}: {
  viewport: HTMLElement | null;
  text: string;
  pieceCount: number;
  /** A piece's shown text, with "\0" between blocks. */
  pieceText: (index: number) => string;
  cwd: string;
  path: string;
  draftTarget: ComposerThreadTarget;
}) {
  const gt = useGT();
  const toolbar = useRef<HTMLDivElement>(null);
  const observed = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const [selection, setSelection] = useState<(Passage & { position: SelectionPoint }) | null>(null);
  const [editor, setEditor] = useState<(Passage & { text: string }) | null>(null);
  const comments = useComposerDraftStore(
    (store) => store.getComposerDraft(draftTarget)?.reviewComments ?? EMPTY_COMMENTS,
  );
  const dismiss = () => {
    observed.current?.cancel();
    setSelection(null);
  };
  const save = (anchor: MarkdownFileComment, text: string) => {
    const record = writeMarkdownFileComment(anchor, text);
    if (!record) return false;
    useComposerDraftStore
      .getState()
      .addReviewComment(
        draftTarget,
        { ...reviewCommentFromRecord(record), id: producerId(record) },
        { insertAtCaret: false },
      );
    setEditor(null);
    return true;
  };
  const cite = (action: "comment" | "preset", initialText?: string) => {
    if (!selection || window.getSelection()?.isCollapsed !== false) return false;
    if (action === "preset") {
      if (!initialText || !save(selection.anchor, initialText)) return false;
    } else {
      const previous = comments.find((comment) => comment.id === producerId(selection.anchor));
      setEditor({ ...selection, text: initialText ?? previous?.text ?? "" });
    }
    window.getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
  const startComment = useEffectEvent((event: KeyboardEvent | ClipboardEvent) => {
    if (!selection) return;
    if (
      event instanceof KeyboardEvent &&
      event.key === "Tab" &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.isComposing &&
      !event.defaultPrevented &&
      !toolbar.current?.contains(document.activeElement)
    ) {
      const button = toolbar.current?.querySelector("button");
      if (button) {
        event.preventDefault();
        event.stopPropagation();
        button.focus({ preventScroll: true });
      }
      return;
    }
    const text =
      event instanceof ClipboardEvent
        ? selectionCommentPaste(event)
        : selectionCommentCharacter(event, selectionInputIsEditable(event));
    if (text !== null && cite("comment", text)) {
      event.preventDefault();
      event.stopPropagation();
    }
  });
  const source = { cwd, path, markdown: maskMarkdownFrontmatter(text), firstLine: 1 };
  const readRendered = useEffectEvent((element: HTMLElement) =>
    readRenderedFile(element, pieceCount, pieceText),
  );
  const capture = useEffectEvent(
    (element: HTMLElement, chunk: HTMLElement, native: Selection | null) => {
      const captured = captureRenderedSelection(chunk, native);
      if (!captured) return null;
      const rendered = readRendered(element);
      const offset = rendered.starts[Number(chunk.dataset.markdownCommentChunk)];
      if (offset === undefined) return null;
      const anchor = captureMarkdownFileComment(source, rendered.text, {
        start: offset + captured.start,
        end: offset + captured.end,
      });
      return anchor && { anchor, range: captured.range };
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes native selections and input in the Markdown preview
  useEffect(() => {
    if (!viewport) return;
    const observer = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbar.current,
      immediateMultiClick: true,
      restoreAfterScroll: true,
      onSelection(pointer, extending) {
        const native = window.getSelection();
        const node = native?.anchorNode;
        const chunk = (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>(
          CHUNK,
        );
        const captured =
          chunk && viewport.contains(chunk) ? capture(viewport, chunk, native) : null;
        if (!captured) {
          setSelection(null);
          return;
        }
        const bounds = viewport.getBoundingClientRect();
        const rects = Array.from(captured.range.getClientRects()).filter((rect) =>
          isSelectionRectVisible(rect, [bounds]),
        );
        const rect =
          rects.find((line) => pointer && pointer.y >= line.top && pointer.y <= line.bottom) ??
          rects.at(-1);
        if (!rect) {
          setSelection(null);
          return;
        }
        const position = resolveSelectionActionPosition({
          bounds,
          selectionRect: rect,
          pointer: pointer && { x: pointer.x, y: rect.bottom + 4 },
          viewport: { width: window.innerWidth, height: window.innerHeight },
        });
        setSelection((current) => ({
          ...captured,
          position: extending && current ? current.position : position,
        }));
      },
      onDismiss: () => setSelection(null),
    });
    observed.current = observer;
    const input = (event: KeyboardEvent | ClipboardEvent) => startComment(event);
    document.addEventListener("selectionchange", observer.selectionChanged);
    document.addEventListener("keydown", input, true);
    document.addEventListener("paste", input, true);
    return () => {
      observer.dispose();
      observed.current = null;
      document.removeEventListener("selectionchange", observer.selectionChanged);
      document.removeEventListener("keydown", input, true);
      document.removeEventListener("paste", input, true);
    };
  }, [viewport]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- paints draft ranges in the browser and restores them when virtualized chunks remount
  useEffect(() => {
    if (!viewport || !comments.length || typeof Highlight === "undefined") return;
    const records = comments
      .filter((comment) => comment.sectionId.startsWith("markdown-file:"))
      .map(reviewCommentContextRecord);
    if (records.length === 0) return;
    const highlight = CSS.highlights.get(HIGHLIGHT) ?? new Highlight();
    CSS.highlights.set(HIGHLIGHT, highlight);
    let entries: (Passage & { text: string })[] = [];
    const clear = () => {
      for (const { range } of entries) highlight.delete(range);
      entries = [];
    };
    const redraw = () => {
      clear();
      const rendered = readRendered(viewport);
      const chunks = [...chunksIn(viewport)];
      for (const record of records) {
        const offsets = restoreMarkdownFileComment(source, rendered.text, record);
        if (!offsets) continue;
        const index = rendered.starts.findLastIndex((start) => start <= offsets.start);
        const chunk = chunks.find((node) => Number(node.dataset.markdownCommentChunk) === index);
        if (!chunk) continue;
        const start = rendered.starts[index]!;
        const range = resolveRenderedSelection(chunk, offsets.start - start, offsets.end - start);
        if (!range) continue;
        highlight.add(range);
        entries.push({ range, anchor: record, text: record.text });
      }
    };
    const observer = new MutationObserver(redraw);
    const click = (event: MouseEvent) => {
      if (
        !window.getSelection()?.isCollapsed ||
        event.detail > 1 ||
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        (event.target instanceof Element && event.target.closest("a, button, input, textarea"))
      )
        return;
      const match = entries.find(({ range }) =>
        Array.from(range.getClientRects()).some(
          (rect) =>
            event.clientX >= rect.left &&
            event.clientX <= rect.right &&
            event.clientY >= rect.top &&
            event.clientY <= rect.bottom,
        ),
      );
      if (match) setEditor(match);
    };
    observer.observe(viewport, { childList: true, characterData: true, subtree: true });
    viewport.addEventListener("click", click);
    redraw();
    return () => {
      observer.disconnect();
      viewport.removeEventListener("click", click);
      clear();
      if (highlight.size === 0) CSS.highlights.delete(HIGHLIGHT);
    };
  }, [source, comments, viewport]);

  if (editor && viewport) {
    const existing = comments.some((comment) => comment.id === producerId(editor.anchor));
    return (
      <Popover
        open
        onOpenChange={(open) => {
          if (!open) setEditor(null);
        }}
      >
        <PopoverPopup
          anchor={{
            contextElement: viewport,
            getBoundingClientRect: () => editor.range.getBoundingClientRect(),
          }}
          width="md"
          padding="none"
          aria-label={gt`Comment`}
          initialFocus={false}
        >
          <div className="flex items-start gap-2 px-3 pt-2">
            <p className="line-clamp-2 min-w-0 flex-1 text-xs text-muted-foreground">
              {editor.anchor.diff}
            </p>
            {existing ? (
              <Button
                variant="ghost-muted"
                size="xs"
                onClick={() => {
                  useComposerDraftStore
                    .getState()
                    .removeReviewComment(draftTarget, producerId(editor.anchor));
                  setEditor(null);
                }}
              >{gt`Delete comment`}</Button>
            ) : null}
          </div>
          <DiffCommentAnnotation
            kind="draft"
            rangeLabel={editor.anchor.rangeLabel}
            text={editor.text}
            onTextChange={(text) => setEditor({ ...editor, text })}
            onCancel={() => setEditor(null)}
            onComment={(text) => {
              save(editor.anchor, text);
            }}
          />
        </PopoverPopup>
      </Popover>
    );
  }
  return selection ? (
    <AssistantSelectionActions
      toolbarRef={toolbar}
      position={selection.position}
      tooLong={false}
      onCite={cite}
      onDismiss={dismiss}
      portal={document.body}
    />
  ) : null;
}

function producerId(record: Pick<ReviewCommentContextRecord, "contextId">) {
  return record.contextId.replace(/^review-comment_/, "");
}
