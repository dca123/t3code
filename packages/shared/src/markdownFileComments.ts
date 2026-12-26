import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts/assistantCitations";
import {
  COMPOSER_CONTEXT_LABEL_MAX_CHARS,
  COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS,
  ComposerContextId,
  type ReviewCommentContextRecord,
} from "@t3tools/contracts/composerContext";
import * as Hash from "effect/Hash";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { Nodes } from "mdast";

const parser = unified().use(remarkParse).use(remarkGfm).freeze();

export type MarkdownFileCommentSource = {
  readonly cwd: string;
  readonly path: string;
  readonly markdown: string;
  readonly firstLine: number;
};

// Parsing a whole file is slow, and every highlight redraw asks for the same source again.
const sourceTexts = new WeakMap<MarkdownFileCommentSource, ReturnType<typeof readSourceText>>();

export type MarkdownFileComment = Omit<ReviewCommentContextRecord, "text">;

function quoteRanges(rendered: string, text: string) {
  const normalized = rendered.replace(/\s+/g, " ");
  const ranges: { start: number; end: number }[] = [];
  for (let at = normalized.indexOf(text); at !== -1; at = normalized.indexOf(text, at + 1)) {
    ranges.push({ start: at, end: at + text.length });
  }
  return ranges;
}

function sourceText(source: MarkdownFileCommentSource) {
  let text = sourceTexts.get(source);
  if (!text) sourceTexts.set(source, (text = readSourceText(source.markdown)));
  return text;
}

function readSourceText(markdown: string) {
  let rendered = "";
  let space = false;
  const lines: { start: number; end: number; line: number }[] = [];
  const append = (value: string, first: number, last: number) => {
    for (const [index, part] of value.split(/\r\n|\r|\n/).entries()) {
      if (index > 0) space = true;
      const line = Math.min(first + index, last);
      for (const run of part.match(/\s+|\S+/g) ?? []) {
        if (/^\s/.test(run)) {
          space = true;
        } else {
          if (space && rendered) rendered += " ";
          space = false;
          const start = rendered.length;
          rendered += run;
          lines.push({ start, end: rendered.length, line });
        }
      }
    }
  };
  const visit = (node: Nodes) => {
    if (["definition", "image", "imageReference", "footnoteDefinition"].includes(node.type)) return;
    const position = node.position;
    const inline = [
      "paragraph",
      "heading",
      "tableCell",
      "link",
      "linkReference",
      "emphasis",
      "strong",
      "delete",
    ].includes(node.type);
    if ("children" in node) {
      for (const child of node.children) {
        if (!inline) space = true;
        visit(child);
      }
    } else if (node.type === "break") {
      space = true;
    } else if (position && "value" in node && typeof node.value === "string" && node.value) {
      if (node.type === "html" && /^<\/?[\w-]+[^>]*>$/.test(node.value.trim())) return;
      const start = position.start.line;
      const end = position.end.line;
      const code =
        node.type === "code" &&
        /^ {0,3}(?:`{3,}|~{3,})/.test(markdown.slice(position.start.offset, position.end.offset));
      const first = code ? start + 1 : start;
      const span = node.value.split(/\r\n|\r|\n/).length;
      append(node.value, first, Math.min(first + span - 1, end));
    }
  };
  visit(parser.parse(markdown));
  return { rendered, lines };
}

function sectionPrefix(source: MarkdownFileCommentSource) {
  return `markdown-file:${Hash.string(`${source.cwd}\0${source.path}`)}:${source.firstLine}:`;
}

export function captureMarkdownFileComment(
  source: MarkdownFileCommentSource,
  rendered: string,
  selection: { start: number; end: number },
): MarkdownFileComment | null {
  const selected = rendered.slice(selection.start, selection.end);
  const text = selected.replace(/\s+/g, " ").trim();
  if (!text || text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH || source.path.length > 2_048) {
    return null;
  }
  const selectionStart = rendered
    .slice(0, selection.start + selected.length - selected.trimStart().length)
    .replace(/\s+/g, " ").length;
  const displayMatches = quoteRanges(rendered, text);
  const occurrence = displayMatches.findIndex(({ start }) => start === selectionStart);
  if (occurrence < 0) return null;
  const projection = sourceText(source);
  const sourceMatches = quoteRanges(projection.rendered, text);
  if (sourceMatches.length !== displayMatches.length) return null;
  const match = sourceMatches[occurrence];
  if (!match) return null;
  const first = projection.lines.find((span) => span.end > match.start);
  const last = projection.lines.findLast((span) => span.start < match.end);
  if (!first || !last) return null;
  const startLine = source.firstLine + first.line - 1;
  const endLine = source.firstLine + last.line - 1;
  const rangeLabel = startLine === endLine ? `L${startLine}` : `L${startLine} to L${endLine}`;
  const sectionId = `${sectionPrefix(source)}${occurrence}`;
  return {
    version: 1,
    kind: "review-comment",
    contextId: ComposerContextId.make(
      `review-comment_markdown_${startLine}_${endLine}_${occurrence}_${Hash.string(`${sectionId}\0${text}`)}`,
    ),
    label: `${source.path} ${rangeLabel}`.slice(-COMPOSER_CONTEXT_LABEL_MAX_CHARS),
    sectionId,
    sectionTitle: "Rendered markdown selection",
    filePath: source.path,
    startIndex: startLine - 1,
    endIndex: endLine - 1,
    rangeLabel,
    diff: text,
    fenceLanguage: "text",
  };
}

export function restoreMarkdownFileComment(
  source: MarkdownFileCommentSource,
  rendered: string,
  comment: ReviewCommentContextRecord,
) {
  const prefix = sectionPrefix(source);
  if (comment.filePath !== source.path || !comment.sectionId.startsWith(prefix)) return null;
  const occurrence = comment.sectionId.slice(prefix.length);
  if (!/^\d+$/.test(occurrence) || !comment.diff.trim()) return null;
  const range = quoteRanges(rendered, comment.diff)[Number(occurrence)];
  if (!range) return null;
  const rawOffset = (normalizedOffset: number) => {
    let remaining = normalizedOffset;
    for (const part of rendered.matchAll(/\s+|\S+/g)) {
      const value = part[0];
      const space = /^\s/.test(value);
      const length = space ? 1 : value.length;
      if (remaining <= length) {
        return part.index + (space && remaining > 0 ? value.length : remaining);
      }
      remaining -= length;
    }
    return rendered.length;
  };
  const selection = { start: rawOffset(range.start), end: rawOffset(range.end) };
  return captureMarkdownFileComment(source, rendered, selection)?.contextId === comment.contextId
    ? selection
    : null;
}

export function writeMarkdownFileComment(anchor: MarkdownFileComment, text: string) {
  const comment = text.trim().slice(0, COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS);
  return comment ? { ...anchor, text: comment } : null;
}
