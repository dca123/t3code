import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  MessageId,
  type AssistantCitation,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { MessageSquareIcon } from "lucide-react";
import { useGT } from "gt-react";
import { Volume2Icon } from "lucide-react";
import { createPortal } from "react-dom";
import {
  captureAssistantTextSelection,
  type AssistantCitationSourceAnchor,
  type AssistantMessageSourceAnchor,
} from "~/lib/assistantTextSelection";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionActionPosition,
  type SelectionActionPoint,
} from "~/lib/selectionActions";
import { Button } from "../ui/button";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";
import { selectionCommentCharacter } from "./assistantDraftCitations";
import { selectionCommentPaste, selectionInputIsEditable } from "./composerFocusRedirect";

export function AssistantSelectionToolbar({
  viewport,
  threadRef,
  onCite,
  readFromHere,
}: {
  viewport: HTMLElement | null;
  threadRef: ScopedThreadRef;
  onCite?: (
    citation: AssistantCitation,
    sourceAnchor: AssistantCitationSourceAnchor,
    action: "comment" | "preset",
  ) => boolean;
  /** Reads a reply aloud from the start of the selection. */
  readFromHere?: {
    readonly canRead: (messageId: MessageId) => boolean;
    readonly read: (messageId: MessageId, node: Node, offset: number) => void;
  };
}) {
  const [selection, setSelection] = useState<{
    citation: AssistantCitation;
    position: SelectionActionPoint;
    sourceAnchor: AssistantMessageSourceAnchor;
  } | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const cite = (action: "comment" | "preset", comment?: string) => {
    if (!selection || selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH)
      return false;
    const citation =
      comment === undefined ? selection.citation : { ...selection.citation, comment };
    if (!onCite?.(citation, selection.sourceAnchor, action)) return false;
    window.getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
  const onSelectionKey = useEffectEvent((event: KeyboardEvent) => {
    if (!selection || event.isComposing || event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      dismiss();
      return;
    }
    const character = selectionCommentCharacter(event, selectionInputIsEditable(event));
    if (character !== null && cite("comment", character)) {
      event.preventDefault();
      event.stopPropagation();
    }
  });
  const onSelectionPaste = useEffectEvent((event: ClipboardEvent) => {
    if (!selection || window.getSelection()?.isCollapsed !== false) return;
    const text = selectionCommentPaste(event);
    if (text !== null && cite("comment", text.slice(0, ASSISTANT_CITATION_MAX_COMMENT_LENGTH))) {
      event.preventDefault();
      event.stopPropagation();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and keydown to track text selections in the viewport
  useEffect(() => {
    if (!viewport || hiddenThread) return;
    const clear = () => setSelection(null);
    const update = (pointer: SelectionActionPoint | null, extending: boolean) => {
      const nativeSelection = window.getSelection();
      const captured = captureAssistantTextSelection(viewport, nativeSelection);
      const messageId = captured?.source.dataset.assistantCitationSource;
      if (!captured || !messageId) {
        clear();
        return;
      }
      const rect = captured.range.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      if (!isSelectionRectVisible(rect, [viewportRect])) {
        clear();
        return;
      }
      // A selection can cross blocks with different clipping ancestors.
      const common = captured.range.commonAncestorContainer;
      const walker = document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
      let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
      let visible = false;
      for (; node && !visible; node = walker.nextNode()) {
        if (!captured.range.intersectsNode(node)) continue;
        if (node.parentElement && getComputedStyle(node.parentElement).userSelect === "none")
          continue;
        const fragment = document.createRange();
        fragment.selectNodeContents(node);
        if (node === captured.range.startContainer) {
          fragment.setStart(node, captured.range.startOffset);
        }
        if (node === captured.range.endContainer) {
          fragment.setEnd(node, captured.range.endOffset);
        }
        if (!fragment.toString().trim()) continue;
        const lines = Array.from(fragment.getClientRects());
        if (!lines.some((line) => isSelectionRectVisible(line, [viewportRect]))) continue;
        const clips: Pick<DOMRect, "left" | "right" | "top" | "bottom">[] = [viewportRect];
        for (
          let element = node.parentElement;
          element && element !== viewport;
          element = element.parentElement
        ) {
          const style = getComputedStyle(element);
          const clipX = style.overflowX !== "visible";
          const clipY = style.overflowY !== "visible";
          if (!clipX && !clipY) continue;
          const bounds = element.getBoundingClientRect();
          const left = bounds.left + element.clientLeft;
          const top = bounds.top + element.clientTop;
          clips.push({
            left: clipX ? left : -Infinity,
            right: clipX ? left + element.clientWidth : Infinity,
            top: clipY ? top : -Infinity,
            bottom: clipY ? top + element.clientHeight : Infinity,
          });
        }
        visible = lines.some((line) => isSelectionRectVisible(line, clips));
      }
      if (!visible) {
        clear();
        return;
      }
      const rects = captured.range.getClientRects();
      const pointerLine =
        pointer === null
          ? undefined
          : Array.from(rects).find(
              (line) =>
                pointer.x >= line.left - 8 &&
                pointer.x <= line.right + 8 &&
                pointer.y >= line.top - 8 &&
                pointer.y <= line.bottom + 8,
            );
      // Below the clicked line, so the third click of a triple click still lands on text.
      const anchor = pointer && pointerLine ? { x: pointer.x, y: pointerLine.bottom + 4 } : null;
      const position = resolveSelectionActionPosition({
        bounds: viewportRect,
        selectionRect: rects.item(rects.length - 1) ?? rect,
        pointer: anchor,
        viewport: { width: window.innerWidth, height: window.innerHeight },
      });
      setSelection((current) => ({
        sourceAnchor: { source: captured.source, range: captured.range, viewport },
        citation: {
          version: 1,
          ...threadRef,
          messageId: MessageId.make(messageId),
          ...captured.selector,
        },
        // A triple click grows the shown selection; the actions stay where the user aimed.
        position: extending && current ? current.position : position,
      }));
    };
    const actions = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;
    const focusActions = (event: KeyboardEvent) => {
      onSelectionKey(event);
      const toolbar = toolbarRef.current;
      if (
        backgroundThread ||
        event.key !== "Tab" ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing ||
        event.defaultPrevented ||
        !toolbar ||
        toolbar.contains(event.target as Node)
      ) {
        return;
      }
      const action = toolbar.querySelector<HTMLButtonElement>("button:enabled");
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      action.focus({ preventScroll: true });
    };
    document.addEventListener("keydown", focusActions, true);
    const paste = (event: ClipboardEvent) => onSelectionPaste(event);
    document.addEventListener("paste", paste, true);
    document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      document.removeEventListener("keydown", focusActions, true);
      document.removeEventListener("paste", paste, true);
      document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [backgroundThread, hiddenThread, threadRef, viewport]);

  if (!selection || hiddenThread) return null;
  const { messageId } = selection.citation;
  const readable = readFromHere?.canRead(messageId) === true;
  const read = () => {
    const { range } = selection.sourceAnchor;
    readFromHere?.read(messageId, range.startContainer, range.startOffset);
    window.getSelection()?.removeAllRanges();
    dismiss();
  };
  if (!onCite && !readable) return null;
  return (
    <AssistantSelectionActions
      toolbarRef={toolbarRef}
      position={selection.position}
      tooLong={selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH}
      {...(onCite ? { onCite: cite } : {})}
      {...(readable ? { onRead: read } : {})}
      onDismiss={dismiss}
      portal={document.body}
    />
  );
}

export function AssistantSelectionActions({
  toolbarRef,
  position,
  tooLong,
  onCite,
  onRead,
  onDismiss,
  portal,
}: {
  toolbarRef: RefObject<HTMLDivElement | null>;
  position: SelectionActionPoint;
  tooLong: boolean;
  onCite?: (action: "comment" | "preset", comment?: string) => boolean;
  onRead?: () => void;
  onDismiss: () => void;
  portal: HTMLElement;
}) {
  const gt = useGT();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clamps the toolbar inside the window before paint
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar) return;
    const rect = toolbar.getBoundingClientRect();
    const left = Math.max(8, Math.min(position.x, window.innerWidth - rect.width - 8));
    const top = Math.max(8, Math.min(position.y, window.innerHeight - rect.height - 8));
    const bounds = portal === document.body ? null : portal.getBoundingClientRect();
    toolbar.style.left = `${left - (bounds === null ? 0 : bounds.left + portal.clientLeft)}px`;
    toolbar.style.top = `${top - (bounds === null ? 0 : bounds.top + portal.clientTop)}px`;
  }, [portal, position, toolbarRef]);
  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={gt`Annotate selection`}
      data-assistant-selection-toolbar="true"
      className="fixed z-50 flex max-w-[calc(100vw-1rem)] gap-1 rounded-md border border-border bg-popover p-1 shadow-md"

      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          onDismiss();
        }
      }}
    >
      {onCite ? (
        <>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label={tooLong ? gt`Selection is too long to cite` : gt`Comment`}
            disabled={tooLong}
            onClick={() => onCite("comment")}
          >
            {tooLong ? gt`Shorten selection` : <MessageSquareIcon aria-hidden="true" />}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label={gt`Looks good`}
            disabled={tooLong}
            onClick={() => onCite("preset", "Looks good")}
          >
            {"\uD83D\uDC4D"}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label={gt`Can you explain this?`}
            disabled={tooLong}
            onClick={() => onCite("preset", "Can you explain this?")}
          >
            {"\u2753"}
          </Button>
        </>
      ) : null}
      {onRead ? (
        <Button type="button" size="xs" variant="glass" onClick={onRead}>
          <Volume2Icon aria-hidden="true" className="size-3.5" />
          {gt`Read from here`}
        </Button>
      ) : null}
    </div>,
    portal,
  );
}
