import { useAtomValue } from "@effect/atom-react";
import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { MessageSquareIcon } from "lucide-react";
import {
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { resolveShortcutCommand, type ShortcutMatchContext } from "~/keybindings";
import {
  captureAssistantTextSelection,
  type AssistantCitationSourceAnchor,
  type AssistantMessageSourceAnchor,
} from "~/lib/assistantTextSelection";
import { isEditableFocused } from "~/lib/editableFocus";
import {
  intersectSelectionRects,
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
  selectionClipRects,
  type SelectionPoint,
} from "~/lib/selectionActions";
import { isElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";
import { selectionCommentCharacter } from "./assistantDraftCitations";
import { selectionCommentPaste, selectionInputIsEditable } from "./composerFocusRedirect";

type SelectionToolbarPlacement = Pick<
  Parameters<typeof resolveSelectionToolbarPosition>[0],
  "bounds" | "selection" | "anchorLeft" | "releaseX"
>;
type CitationAction = "comment" | "preset";

export function AssistantSelectionToolbar({
  viewport,
  isWorking,
  threadRef,
  onCite,
  getShortcutContext,
}: {
  viewport: HTMLElement | null;
  isWorking: boolean;
  threadRef: ScopedThreadRef;
  onCite: (
    citation: AssistantCitation,
    sourceAnchor: AssistantCitationSourceAnchor,
    action: CitationAction,
  ) => boolean;
  getShortcutContext?: ((target?: EventTarget | null) => ShortcutMatchContext) | undefined;
}) {
  const [selection, setSelection] = useState<{
    citation: AssistantCitation;
    placement: SelectionToolbarPlacement;
    sourceAnchor: AssistantMessageSourceAnchor;
  } | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const citeButtonRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const cite = (action: CitationAction, comment?: string, clickedAt?: SelectionPoint) => {
    if (!selection || selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH)
      return false;
    const citation =
      comment === undefined ? selection.citation : { ...selection.citation, comment };
    let { sourceAnchor } = selection;
    if (clickedAt) {
      const source = sourceAnchor.source.getBoundingClientRect();
      sourceAnchor = {
        ...sourceAnchor,
        clickedAt: { x: clickedAt.x - source.left, y: clickedAt.y - source.top },
      };
    }
    if (!onCite(citation, sourceAnchor, action)) return false;
    view.getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
  const onSelectionKey = useEffectEvent((event: KeyboardEvent) => {
    const toolbar = toolbarRef.current;
    if (!toolbar || event.isComposing || event.defaultPrevented) return;
    const citeButton = citeButtonRef.current;
    if (citeButton && !citeButton.disabled) {
      const context = getShortcutContext?.(event.target) ?? {
        editableFocus: isEditableFocused(event.target),
      };
      if (
        resolveShortcutCommand(event, keybindings, { context }) === "chat.citeSelection" &&
        // Screen readers can select reply text while focus stays in the composer.
        (!context.editableFocus ||
          (viewport !== null && captureAssistantTextSelection(viewport, view.getSelection())))
      ) {
        event.preventDefault();
        event.stopPropagation();
        citeButton.click();
        return;
      }
    }
    if (view.getSelection()?.isCollapsed !== false) return;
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the working row can move the selection without a scroll or selectionchange
  useEffect(() => {
    if (!isWorking && toolbarRef.current) actionsRef.current?.refresh();
  }, [isWorking]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and keydown to track text selections in the viewport
  useEffect(() => {
    if (!viewport || hiddenThread) return;
    const clear = () => setSelection(null);
    const update = (release: SelectionPoint | null, touchClearance: number, extending: boolean) => {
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
        const clips = [viewportRect, ...selectionClipRects(node.parentElement, viewport)];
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
                // The toolbar may cover the composer to stay below text at the end of the timeline.
                bounds: {
                  left: viewportRect.left,
                  top: viewportRect.top,
                  right: viewportRect.right,
                  bottom: view.innerHeight,
                },
                // Text scrolled out of a code block must not push the toolbar away from the rest.
                selection: intersectSelectionRects(rect, [
                  viewportRect,
                  ...selectionClipRects(
                    common.nodeType === Node.ELEMENT_NODE
                      ? (common as Element)
                      : common.parentElement,
                    viewport,
                  ),
                ]),
                // The message's own edge, so selections without a release point share one column.
                anchorLeft: captured.source.getBoundingClientRect().left,
                releaseX: release?.x ?? null,
                touchClearance,
              },
      }));
    };
    const actions = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      canHandleTouchSelection: (target) =>
        isElementOfAnyWindow(target) &&
        !target.closest("a, button, img, [role=button]") &&
        !isEditableFocused(target) &&
        captureAssistantTextSelection(viewport, view.getSelection())?.source.contains(target) ===
          true,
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
  return (
    <AssistantSelectionActions
      toolbarRef={toolbarRef}
      citeButtonRef={citeButtonRef}
      position={selection.placement}
      tooLong={selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH}
      onCite={cite}
      onDismiss={dismiss}
      portal={portalContainer ?? view.document.body}
    />
  );
}

export function AssistantSelectionActions({
  toolbarRef,
  citeButtonRef,
  position,
  tooLong,
  onCite,
  onDismiss,
  portal,
}: {
  toolbarRef: RefObject<HTMLDivElement | null>;
  /** Marks Comment as the target of the Cite Selection shortcut. */
  citeButtonRef?: RefObject<HTMLButtonElement | null>;
  position: SelectionPoint | SelectionToolbarPlacement;
  tooLong: boolean;
  onCite: (action: CitationAction, comment?: string, clickedAt?: SelectionPoint) => boolean;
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
  // Keyboard activation reports detail 0. Keep the comment editor clear of a tapping finger.
  const clickPoint = (event: MouseEvent<HTMLButtonElement>) =>
    event.detail > 0 &&
    !("pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "touch")
      ? { x: event.clientX, y: event.clientY }
      : undefined;
  let citeAction: "enabled" | "disabled" | undefined;
  if (citeButtonRef) citeAction = tooLong ? "disabled" : "enabled";

  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={gt`Annotate selection`}
      data-assistant-selection-toolbar="true"
      data-assistant-selection-menu=""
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
      <Button
        ref={citeButtonRef}
        type="button"
        size="xs"
        variant="ghost"
        aria-label={tooLong ? gt`Selection is too long to cite` : gt`Comment`}
        disabled={tooLong}
        data-assistant-cite-action={citeAction}
        onClick={(event) => onCite("comment", undefined, clickPoint(event))}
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
    </div>,
    portal,
  );
}
