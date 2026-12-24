import { useState, type ComponentProps } from "react";
import { T, useGT } from "gt-react-native";
import { View, ScrollView } from "react-native";
import type { RenderedTextChangeEvent } from "react-native-enriched-markdown";
import type {
  ReviewCommentContextRecord,
  ComposerContextRecord,
} from "@t3tools/contracts/composerContext";
import {
  formatComposerContextReference,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import {
  captureMarkdownFileComment,
  restoreMarkdownFileComment,
  writeMarkdownFileComment,
  type MarkdownFileComment,
  type MarkdownFileCommentSource,
} from "@t3tools/shared/markdownFileComments";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { KeyboardSheetBody } from "../../components/ui/KeyboardSheetBody";
import { Sheet } from "../../components/ui/Sheet";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import {
  captureComposerDraftInsertion,
  getComposerDraftSnapshot,
  insertComposerDraftContext,
  setComposerDraftContext,
  setComposerDraftText,
} from "../../state/use-composer-drafts";

export function fileComments(records: readonly ComposerContextRecord[]) {
  return records.filter(
    (record): record is ReviewCommentContextRecord =>
      record.kind === "review-comment" &&
      "sectionId" in record &&
      record.sectionId.startsWith("markdown-file:"),
  );
}

export function CommentableFileMarkdown({
  source,
  records,
  onEdit,
  ...props
}: ComponentProps<typeof SelectableMarkdownText> & {
  source: MarkdownFileCommentSource;
  records: readonly ReviewCommentContextRecord[];
  onEdit: (choices: readonly MarkdownFileComment[]) => void;
}) {
  const gt = useGT();
  const [rendered, setRendered] = useState<RenderedTextChangeEvent | null>(null);
  const highlights = rendered
    ? records.flatMap((record) => {
        const range = restoreMarkdownFileComment(source, rendered.text, record);
        return range
          ? [{ ...range, record, color: "rgba(251, 191, 36, 0.27)", borderRadius: 2 }]
          : [];
      })
    : [];
  const onSelect: NonNullable<typeof props.onCommentSelection> = ({ text, selection }) => {
    if (!rendered) return;
    const choices = rendered.blocks.flatMap((block) => {
      const start = block.start + selection.start;
      const end = block.start + selection.end;
      if (end > block.end || rendered.text.slice(start, end) !== text) return [];
      const anchor = captureMarkdownFileComment(source, rendered.text, { start, end });
      return anchor ? [anchor] : [];
    });
    if (choices.length) onEdit(choices);
    else Dialog.alert(gt`No selection`, gt`Select a shorter passage and try again.`);
  };
  return (
    <SelectableMarkdownText
      {...props}
      onRenderedTextChange={setRendered}
      onCommentSelection={onSelect}
      highlights={highlights.map(({ start, end, color, borderRadius }) => ({
        start,
        end,
        color,
        borderRadius,
      }))}
      onTextPress={({ text, index }) => {
        if (!rendered) return;
        const positions = rendered.blocks.flatMap((block) =>
          rendered.text.slice(block.start, block.end) === text ? [block.start + index] : [],
        );
        const matches = highlights.filter((entry) =>
          positions.some((position) => position >= entry.start && position < entry.end),
        );
        if (matches.length) onEdit(matches.map(({ record }) => record));
      }}
    />
  );
}

function saveComment(draftKey: string, record: ReviewCommentContextRecord) {
  const draft = getComposerDraftSnapshot(draftKey);
  if (draft.context?.records.some((entry) => entry.contextId === record.contextId)) {
    setComposerDraftContext(draftKey, {
      ...draft.context,
      records: draft.context.records.map((entry) =>
        entry.contextId === record.contextId ? record : entry,
      ),
    });
    return true;
  }
  return insertComposerDraftContext(
    draftKey,
    { text: formatComposerContextReference(record), context: { version: 1, records: [record] } },
    captureComposerDraftInsertion(draftKey, { start: draft.text.length, end: draft.text.length }),
  );
}

export function MarkdownFileCommentEditor({
  choices,
  records,
  draftKey,
  onClose,
}: {
  choices: readonly MarkdownFileComment[];
  records: readonly ReviewCommentContextRecord[];
  draftKey: string;
  onClose: () => void;
}) {
  const gt = useGT();
  const [chosen, setChosen] = useState(() => (choices.length === 1 ? choices[0] : undefined));
  const [text, setText] = useState(
    () => records.find((record) => record.contextId === chosen?.contextId)?.text ?? "",
  );
  const existing = records.find((record) => record.contextId === chosen?.contextId);
  return (
    <Sheet title={gt`Add Comment`} onClose={onClose}>
      {chosen ? (
        <KeyboardSheetBody
          toolbar={
            <>
              {existing ? (
                <ControlPill
                  icon="trash"
                  label={gt`Delete comment`}
                  onPress={() => {
                    const draft = getComposerDraftSnapshot(draftKey);
                    if (!draft.context) return;
                    setComposerDraftText(
                      draftKey,
                      replaceComposerContextReferences(draft.text, (ref) =>
                        ref.contextId === existing.contextId ? "" : ref.source,
                      ),
                    );
                    setComposerDraftContext(draftKey, {
                      ...draft.context,
                      records: draft.context.records.filter(
                        (record) => record.contextId !== existing.contextId,
                      ),
                    });
                    onClose();
                  }}
                />
              ) : null}
              <View className="flex-1" />
              <ControlPill
                icon="arrow.up"
                label={gt({ context: "verb, submit button" })`Comment`}
                variant="primary"
                disabled={!text.trim()}
                onPress={() => {
                  const record = writeMarkdownFileComment(chosen, text);
                  if (!record) return;
                  if (saveComment(draftKey, record)) onClose();
                  else
                    Dialog.alert(
                      gt`Too many context items`,
                      gt`Remove some context from the draft and try again.`,
                    );
                }}
              />
            </>
          }
        >
          <View className="gap-3 px-4 py-3">
            <Text className="text-xs text-foreground-muted" numberOfLines={3}>
              {chosen.rangeLabel}: {chosen.diff}
            </Text>
            <TextInput
              autoFocus
              multiline
              textAlignVertical="top"
              value={text}
              onChangeText={setText}
              accessibilityLabel={gt({ context: "noun, field label" })`Comment`}
              placeholder={gt`Leave a comment...`}
              className="min-h-24 rounded-xl border border-border bg-card p-3 text-foreground"
            />
          </View>
        </KeyboardSheetBody>
      ) : (
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-2 p-4"
        >
          <Text className="text-sm text-foreground-muted">
            <T>Choose which passage to comment on.</T>
          </Text>
          {choices.map((choice) => (
            <ControlPill
              key={choice.contextId}
              label={choice.rangeLabel}
              onPress={() => {
                setChosen(choice);
                setText(
                  records.find((record) => record.contextId === choice.contextId)?.text ?? "",
                );
              }}
            />
          ))}
        </ScrollView>
      )}
    </Sheet>
  );
}
