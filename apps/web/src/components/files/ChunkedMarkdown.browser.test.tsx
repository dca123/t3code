import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useComposerDraftStore } from "~/composerDraftStore";
import { buildMessageContext } from "~/lib/composerContextRecords";
import "~/index.css";
import { act, render } from "../../../test/render";
import { ChunkedMarkdown } from "./ChunkedMarkdown";
import { markdownPieces } from "./markdownPieces";

const markdown = "---\ntitle: Rollout\n---\n\n**Staging checklist**\n\nProduction checklist";

it("collects rendered passages in the owning draft and edits or deletes their highlights", async () => {
  const target = {
    environmentId: EnvironmentId.make("preview-env"),
    threadId: ThreadId.make("preview-thread"),
  };
  const other = { ...target, threadId: ThreadId.make("other-thread") };
  const draft = useComposerDraftStore.getState();
  await using screen = await render(
    <div className="flex h-[420px] w-[600px] flex-col">
      <ChunkedMarkdown
        text={markdown}
        pieces={markdownPieces(markdown, false)}
        cwd="/workspace"
        relativePath="docs/rollout.md"
        threadRef={target}
        commentDraftTarget={target}
        workspaceMutationId={null}
      />
    </div>,
  );
  using _draft = {
    [Symbol.dispose]: () => {
      draft.setReviewComments(target, []);
      draft.setPrompt(target, "");
    },
  };
  const toolbar = page.getByRole("toolbar", { name: "Annotate selection" });
  const textbox = page.getByRole("textbox", { name: /Comment on lines/ });
  const save = page.getByRole("button", { name: "Comment", exact: true });
  const select = async (text: string) => {
    await userEvent.tripleClick(screen.getByText(text, { exact: true }));
    await expect.element(toolbar).toBeVisible();
  };
  await select("Staging checklist");
  await userEvent.keyboard("W");
  await expect.element(textbox).toHaveValue("W");
  await userEvent.fill(textbox, "Who runs this?");
  await save.click();

  await select("Production checklist");
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", "Can we automate this?");
  document.activeElement?.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
  );
  await expect.element(textbox).toHaveValue("Can we automate this?");
  await save.click();

  const current = () => draft.getComposerDraft(target);
  const highlighted = () =>
    [...(CSS.highlights.get("t3-markdown-file-comment") ?? [])].map((range) => range.toString());
  await vi.waitFor(() =>
    expect(highlighted()).toEqual(["Staging checklist", "Production checklist"]),
  );
  expect(draft.getComposerDraft(other)?.reviewComments ?? []).toEqual([]);

  const payload = buildMessageContext({
    reviewComments: current()?.reviewComments ?? [],
    terminalContexts: [],
    previewAnnotations: [],
  });
  expect(payload?.records).toEqual([
    expect.objectContaining({
      filePath: "docs/rollout.md",
      rangeLabel: "L5",
      diff: "Staging checklist",
      text: "Who runs this?",
    }),
    expect.objectContaining({
      filePath: "docs/rollout.md",
      rangeLabel: "L7",
      diff: "Production checklist",
      text: "Can we automate this?",
    }),
  ]);

  await userEvent.click(screen.getByText("Staging checklist", { exact: true }));
  await expect.element(textbox).toHaveValue("Who runs this?");
  await page.getByRole("button", { name: "Delete comment", exact: true }).click();
  await vi.waitFor(() => expect(highlighted()).toEqual(["Production checklist"]));
  await act(() => draft.setReviewComments(target, []));
  await vi.waitFor(() => expect(highlighted()).toEqual([]));
});
