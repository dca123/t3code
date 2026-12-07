import { expect, it } from "vite-plus/test";
import {
  formatComposerContextReference,
  projectComposerContextForProvider,
} from "./composerContextReferences.ts";
import {
  captureMarkdownFileComment,
  restoreMarkdownFileComment,
  writeMarkdownFileComment,
} from "./markdownFileComments.ts";

it("sends the second rendered occurrence as a file quote with its original source lines", () => {
  const source = {
    cwd: "/workspace",
    path: "docs/rollout.md",
    firstLine: 81,
    markdown:
      "## Staging\n\nCheck **the queue**\nbefore launch.\n\n## Production\n\nCheck **the queue**\nbefore launch.",
  };
  const rendered =
    "Staging\nCheck the queue before launch.\nProduction\nCheck the queue\nbefore launch.";
  const anchor = captureMarkdownFileComment(source, rendered, { start: 56, end: 80 });
  if (!anchor) throw new Error("The visible passage did not map to the file");
  const record = writeMarkdownFileComment(anchor, "Who owns this check?");
  if (!record) throw new Error("The comment was not saved");
  expect(record).toMatchObject({
    kind: "review-comment",
    filePath: "docs/rollout.md",
    rangeLabel: "L88 to L89",
    startIndex: 87,
    endIndex: 88,
    diff: "the queue before launch.",
    text: "Who owns this check?",
  });
  expect(restoreMarkdownFileComment(source, rendered, record)).toEqual({ start: 56, end: 80 });
  const projected = projectComposerContextForProvider({
    text: formatComposerContextReference(record),
    records: [record],
  });
  expect(projected).toContain("file: docs/rollout.md\nrange: L88 to L89 (87-88)");
  expect(projected).toContain(
    "comment:\n  Who owns this check?\ntext:\n  the queue before launch.",
  );
});
