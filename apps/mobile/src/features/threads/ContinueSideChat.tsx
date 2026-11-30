import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { sideChatContinuation } from "@t3tools/client-runtime/state/thread-workflows";
import { ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { waitForThreadShell } from "./threadForkNavigation";

export function ContinueSideChat({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const gt = useGT();
  const { environmentId, id, title } = thread;
  const structure = useQuietThreadStructure(scopeThreadRef(environmentId, id));
  const canFork = useAtomValue(threadEnvironment.forkFromRun.permissionAtom(environmentId));
  const forkFromRun = useAtomCommand(threadEnvironment.forkFromRun, { reportFailure: false });
  const selectDetail = useSelectWorkspaceDetail();
  const [continuing, setContinuing] = useState(false);
  const continuation = sideChatContinuation(
    structure?.projection ?? null,
    threadRuntimeIsActive(thread.runtime),
  );

  const disabledReason = () => {
    if (!canFork) return gt("You don't have permission to create a thread here.");
    if (continuation.kind === "running") return gt("Wait for the current turn to finish.");
    if (continuation.kind === "no-reply") return gt("Available after the first completed reply.");
    return null;
  };
  const reason = disabledReason();
  const continueSideChat = async () => {
    if (reason !== null || continuing || continuation.kind !== "ready") return;
    setContinuing(true);
    const threadId = ThreadId.make(uuidv4());
    const result = await forkFromRun({
      environmentId,
      input: {
        sourceThreadId: id,
        targetThreadId: threadId,
        runId: continuation.runId,
        title,
        creationSource: "mobile",
      },
    });
    if (result._tag === "Failure") {
      setContinuing(false);
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(
          gt("Could not continue in a new thread"),
          gt("Reconnect and check the thread list before trying again."),
        );
      }
      return;
    }
    const ready = await waitForThreadShell(scopeThreadRef(environmentId, threadId));
    setContinuing(false);
    if (!ready) {
      Dialog.alert(
        gt("Thread created but not loaded"),
        gt("Reconnect and open the new thread from the thread list."),
      );
      return;
    }
    selectDetail({ name: "Thread", params: { environmentId, threadId } });
  };

  return (
    <View className="flex-row items-center gap-2 px-4 py-2">
      <Button
        label={gt("Continue in new thread")}
        size="compact"
        disabled={reason !== null}
        loading={continuing}
        onPress={() => void continueSideChat()}
      />
      {reason === null ? null : (
        <AppText className="shrink text-xs text-foreground-muted">{reason}</AppText>
      )}
    </View>
  );
}
