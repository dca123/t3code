import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { createContext, use, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { useComposerDraftStore, type ComposerThreadTarget } from "~/composerDraftStore";
import {
  resolveAssistantCitationRange,
  type AssistantMessageSourceAnchor,
} from "~/lib/assistantTextSelection";
import { observeResize } from "~/lib/observeResize";
import { Button } from "../ui/button";
import { removeDraftCitation } from "./assistantDraftCitations";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

type Note = { citation: AssistantCitation; number: number; replyId: MessageId | null };
type Actions = {
  edit: (citation: AssistantCitation, anchor: AssistantMessageSourceAnchor) => void;
  reveal: (messageId: MessageId) => void;
};
const Notes = createContext<
  | (Actions & { remove: (citation: AssistantCitation) => void; bySource: Map<MessageId, Note[]> })
  | null
>(null);

function indexNotes(rows: readonly MessagesTimelineRow[], draft: string, thread: ScopedThreadRef) {
  const bySource = new Map<MessageId, Note[]>();
  function add(text: string, replyId: MessageId | null) {
    if (!text.includes("t3-citation:")) return;
    for (const [index, { citation }] of collectAssistantCitations(text).entries()) {
      if (
        citation.page !== undefined ||
        citation.environmentId !== thread.environmentId ||
        citation.threadId !== thread.threadId
      )
        continue;
      const notes = bySource.get(citation.messageId) ?? [];
      notes.push({ citation, number: index + 1, replyId });
      bySource.set(citation.messageId, notes);
    }
  }
  for (const row of rows) {
    if (row.kind === "message" && row.message.role === "user")
      add(row.message.text, row.message.id);
  }
  add(draft, null);
  for (const notes of bySource.values()) notes.sort((a, b) => a.citation.start - b.citation.start);
  return bySource;
}

export function AirmailMargins({
  children,
  rows,
  thread,
  target,
  edit,
  reveal,
}: Actions & {
  children: ReactNode;
  rows: readonly MessagesTimelineRow[];
  thread: ScopedThreadRef | null;
  target: ComposerThreadTarget | undefined;
}) {
  const draft = useComposerDraftStore((store) => {
    if (!thread) return "";
    const prompt = store.getComposerDraft(target ?? thread)?.prompt;
    return prompt?.includes("t3-citation:")
      ? collectAssistantCitations(prompt)
          .map((item) => item.source)
          .join(" ")
      : "";
  });
  const remove = (citation: AssistantCitation) => {
    if (!thread) return;
    const store = useComposerDraftStore.getState();
    const prompt = store.getComposerDraft(target ?? thread)?.prompt;
    if (prompt) store.setPrompt(target ?? thread, removeDraftCitation(prompt, citation));
  };
  const value = thread ? { bySource: indexNotes(rows, draft, thread), edit, reveal, remove } : null;
  return <Notes value={value}>{children}</Notes>;
}

export function MarginNotes({
  messageId,
  sourceRef,
}: {
  messageId: MessageId;
  sourceRef: RefObject<HTMLDivElement | null>;
}) {
  const context = use(Notes);
  const notes = context?.bySource.get(messageId);
  const railRef = useRef<HTMLDivElement>(null);
  const gt = useGT();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Line positions change as streamed Markdown, fonts and the chat column resize.
  useLayoutEffect(() => {
    const rail = railRef.current,
      source = sourceRef.current;
    if (!rail || !source || !notes) return;
    const highlights = CSS.highlights;
    const name = "airmail-sent";
    const sent = highlights ? (highlights.get(name) ?? new Highlight()) : null;
    const ranges: Range[] = [];
    const clear = () => {
      for (const range of ranges) sent?.delete(range);
      ranges.length = 0;
    };
    const align = () => {
      clear();
      const top = source.getBoundingClientRect().top;
      const items = Array.from(rail.querySelectorAll<HTMLElement>("[data-airmail-note]"));
      const offsets = notes.map(({ citation, replyId }) => {
        const range = resolveAssistantCitationRange(source, citation);
        if (range && replyId !== null && sent) {
          ranges.push(range);
          sent.add(range);
          highlights.set(name, sent);
        }
        return range ? range.getBoundingClientRect().top - top : 0;
      });
      const heights = items.map((item) => item.offsetHeight);
      let bottom = 0;
      for (const [i, item] of items.entries()) {
        const y = Math.max(bottom, offsets[i] ?? 0);
        item.style.setProperty("--note-gap", `${y - bottom}px`);
        bottom = y + (heights[i] ?? 0) + 8;
      }
    };
    const stop = observeResize([source, ...rail.querySelectorAll("[data-airmail-note]")], align);
    align();
    return () => {
      stop();
      clear();
      if (sent?.size === 0) highlights.delete(name);
    };
  }, [notes, sourceRef]);
  if (!context || !notes) return null;
  return (
    <div
      ref={railRef}
      data-airmail-notes=""
      data-thread-find-ignore=""
      data-scroll-anchor-ignore=""
    >
      {notes.map(({ citation, number, replyId }) => (
        <div
          key={`${replyId ?? "draft"}:${number}`}
          data-airmail-note=""
          data-unsent-comment={replyId === null || undefined}
          className="group/note relative"
        >
          <button
            type="button"
            aria-description={citation.text}
            onClick={() => {
              if (replyId !== null) {
                context.reveal(replyId);
                return;
              }
              const source = sourceRef.current;
              const viewport = source?.closest<HTMLElement>("[data-assistant-citation-viewport]");
              const range = source && resolveAssistantCitationRange(source, citation);
              if (source && range && viewport) context.edit(citation, { source, viewport, range });
            }}
          >
            <span>{replyId === null ? gt`Comment ${{ number }}` : gt`Reply ${{ number }}`}</span>
            <span dir="auto">{citation.comment || citation.text}</span>
          </button>
          {replyId === null ? (
            <span className="absolute end-0 top-0 opacity-0 transition-opacity group-hover/note:opacity-100 has-focus-visible:opacity-100 pointer-coarse:opacity-100">
              <Button
                variant="ghost-muted"
                size="icon-xs"
                aria-label={gt`Delete comment`}
                onClick={() => context.remove(citation)}
              >
                <XIcon className="size-3" />
              </Button>
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
}
