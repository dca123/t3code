import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  MessageId,
  type AssistantCitation,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MessageSquareIcon, MessagesSquareIcon, QuoteIcon, Volume2Icon } from "lucide-react";
import {
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  captureAssistantTextSelection,
  type AssistantCitationSourceAnchor,
  type AssistantMessageSourceAnchor,
} from "~/lib/assistantTextSelection";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
  type SelectionActionPoint,
} from "~/lib/selectionActions";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";
import { selectionCommentCharacter } from "./assistantDraftCitations";
import { selectionCommentPaste, selectionInputIsEditable } from "./composerFocusRedirect";

type SelectionToolbarPlacement = Pick<
  Parameters<typeof resolveSelectionToolbarPosition>[0],
  "bounds" | "selection" | "anchorLeft"
>;
type CitationAction = "comment" | "preset";

export function AssistantSelectionToolbar({
  viewport,
  threadRef,
  onCite,
  onAskInSideChat,
  readFromHere,
}: {
  viewport: HTMLElement | null;
  threadRef: ScopedThreadRef;
  onCite?: (
    citation: AssistantCitation,
    sourceAnchor: AssistantCitationSourceAnchor,
    action: CitationAction,
  ) => boolean;
  /** Starts a side chat whose unsent draft cites the selection; false keeps the selection. */
  onAskInSideChat?: (citation: AssistantCitation) => boolean;
  /** Reads a reply aloud from the start of the selection. */
  readFromHere?: {
    readonly canRead: (messageId: MessageId) => boolean;
    readonly read: (messageId: MessageId, node: Node, offset: number) => void;
  };
}) {
  const [selection, setSelection] = useState<{
    citation: AssistantCitation;
    placement: SelectionToolbarPlacement;
    sourceAnchor: AssistantMessageSourceAnchor;
  } | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const cite = (action: CitationAction, comment?: string) => {
    if (!selection || selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH)
      return false;
    const citation =
      comment === undefined ? selection.citation : { ...selection.citation, comment };
    if (!onCite?.(citation, selection.sourceAnchor, action)) return false;
    view.getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
  const onSelectionKey = useEffectEvent((event: KeyboardEvent) => {
    if (!toolbarRef.current || view.getSelection()?.isCollapsed !== false) return;
    const character = selectionCommentCharacter(event, selectionInputIsEditable(event));
    if (character !== null && cite("comment", character)) {
      event.preventDefault();
      event.stopPropagation();
    }
  });
  const onSelectionPaste = useEffectEvent((event: ClipboardEvent) => {
    if (!toolbarRef.current || view.getSelection()?.isCollapsed !== false) return;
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
    const update = (_pointer: SelectionActionPoint | null, extending: boolean) => {
      const nativeSelection = view.getSelection();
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
      const walker = view.document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
      let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
      let visible = false;
      for (; node && !visible; node = walker.nextNode()) {
        if (!captured.range.intersectsNode(node)) continue;
        if (node.parentElement && view.getComputedStyle(node.parentElement).userSelect === "none")
          continue;
        const fragment = view.document.createRange();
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
          const style = view.getComputedStyle(element);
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
      setSelection((current) => ({
        sourceAnchor: { source: captured.source, range: captured.range, viewport },
        citation: {
          version: 1,
          ...threadRef,
          messageId: MessageId.make(messageId),
          ...captured.selector,
        },
        placement:
          extending && current?.sourceAnchor.source === captured.source
            ? current.placement
            : {
                bounds: viewportRect,
                selection: rect,
                // The message's own edge, so every selection in it shows the actions in one column.
                anchorLeft: captured.source.getBoundingClientRect().left,
              },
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
    const paste = (event: ClipboardEvent) => onSelectionPaste(event);
    view.document.addEventListener("keydown", focusActions, true);
    view.document.addEventListener("paste", paste, true);
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("keydown", focusActions, true);
      view.document.removeEventListener("paste", paste, true);
      view.document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [backgroundThread, hiddenThread, threadRef, view, viewport]);

  if (!selection || hiddenThread) return null;
  const tooLong = selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const askInSideChat = () => {
    if (tooLong || !onAskInSideChat?.(selection.citation)) return;
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  const { messageId } = selection.citation;
  const readable = readFromHere?.canRead(messageId) === true;
  const read = () => {
    const { range } = selection.sourceAnchor;
    readFromHere?.read(messageId, range.startContainer, range.startOffset);
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  if (!onCite && !onAskInSideChat && !readable) return null;
  return (
    <AssistantSelectionActions
      toolbarRef={toolbarRef}
      position={selection.placement}
      tooLong={tooLong}
      {...(onCite ? { onCite: cite, onQuote: () => cite("preset") } : {})}
      {...(onAskInSideChat ? { onAskInSideChat: askInSideChat } : {})}
      {...(readable ? { onRead: read } : {})}
      onDismiss={dismiss}
      portal={portalContainer ?? view.document.body}
    />
  );
}

export function AssistantSelectionActions({
  toolbarRef,
  position,
  tooLong,
  onCite,
  onQuote,
  onAskInSideChat,
  onRead,
  onDismiss,
  portal,
}: {
  toolbarRef: RefObject<HTMLDivElement | null>;
  position: SelectionActionPoint | SelectionToolbarPlacement;
  tooLong: boolean;
  onCite?: (action: CitationAction, comment?: string) => boolean;
  onQuote?: () => void;
  onAskInSideChat?: () => void;
  onRead?: () => void;
  onDismiss: () => void;
  portal: HTMLElement;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the rendered toolbar to fit it beside the selection before paint
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar) return;
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    toolbar.style.left = "0px";
    toolbar.style.maxWidth = `${"x" in position ? viewport.width - 16 : resolveSelectionToolbarMaxWidth({ bounds: position.bounds, viewport })}px`;
    const size = { width: toolbar.offsetWidth, height: toolbar.offsetHeight };
    if ("x" in position) {
      // The HTML preview can mount inside its own fullscreen dialog rather than the page.
      const bounds = portal.getBoundingClientRect();
      const container = toolbar.offsetParent === portal ? bounds : null;
      toolbar.style.left = `${Math.max(8, Math.min(position.x, viewport.width - size.width - 8)) - (container ? container.left + portal.clientLeft : 0)}px`;
      toolbar.style.top = `${Math.max(8, Math.min(position.y, viewport.height - size.height - 8)) - (container ? container.top + portal.clientTop : 0)}px`;
      return;
    }
    const point = resolveSelectionToolbarPosition({ ...position, size, viewport });
    toolbar.style.left = `${point.x}px`;
    toolbar.style.top = `${point.y}px`;
  });

  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={onQuote || onAskInSideChat ? gt`Selection actions` : gt`Annotate selection`}
      data-assistant-selection-toolbar="true"
      className="fixed z-50 flex flex-wrap gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          onDismiss();
        }
      }}
    >
      {onQuote ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          aria-label={tooLong ? gt`Selection is too long to cite` : gt`Cite selection in composer`}
          onClick={onQuote}
        >
          <QuoteIcon aria-hidden="true" />
          {tooLong
            ? gt`Shorten selection`
            : gt({ context: "verb, button that quotes the selected text" })`Cite`}
        </Button>
      ) : null}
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
      {onAskInSideChat ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          onClick={onAskInSideChat}
        >
          <MessagesSquareIcon aria-hidden="true" />
          {gt`Ask in side chat`}
        </Button>
      ) : null}
      {onRead ? (
        <Button type="button" size="sm" variant="ghost" onClick={onRead}>
          <Volume2Icon aria-hidden="true" />
          {gt`Read from here`}
        </Button>
      ) : null}
    </div>,
    portal,
  );
}
