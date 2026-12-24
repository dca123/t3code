import { useAtomValue } from "@effect/atom-react";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { useGT } from "gt-react";
import { EllipsisIcon, PhoneIcon } from "lucide-react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";

const readCallLog = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "thread-voice:log",
  tag: WS_METHODS.threadVoiceLog,
});

function CallLogMenu({
  callId,
  target,
}: {
  readonly callId: string;
  readonly target: ScopedThreadRef;
}) {
  const gt = useGT();
  const allowed = useAtomValue(readCallLog.permissionAtom(target.environmentId));
  const read = useAtomCommand(readCallLog, { reportFailure: false, reportDefect: false });
  if (!allowed) return null;

  const copy = async () => {
    const copyFailed = () =>
      toastManager.add({ type: "error", title: gt`Could not copy call log` });
    if (!navigator.clipboard?.writeText) {
      copyFailed();
      return;
    }
    try {
      const text = read({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, callId },
      }).then((result) => {
        if (result._tag !== "Success" || result.value === null)
          return Promise.reject(new Error("Call log unavailable"));
        return result.value;
      });
      const write =
        typeof navigator.clipboard.write === "function" && typeof ClipboardItem !== "undefined"
          ? navigator.clipboard.write([
              new ClipboardItem({
                "text/plain": text.then((value) => new Blob([value], { type: "text/plain" })),
              }),
            ])
          : text.then((value) => navigator.clipboard.writeText(value));
      await Promise.all([write, text]);
      toastManager.add({ type: "success", title: gt`Call log copied` });
    } catch {
      copyFailed();
    }
  };

  return (
    <Menu>
      <MenuTrigger
        render={<Button size="icon-xs" variant="ghost" aria-label={gt`Voice call actions`} />}
      >
        <EllipsisIcon aria-hidden="true" />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem
          onClick={() => {
            void copy();
          }}
        >
          {gt`Copy call log`}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

export function ThreadVoiceCallRow({
  callId,
  threadRef,
}: {
  readonly callId: string;
  readonly threadRef: ScopedThreadRef | null;
}) {
  const gt = useGT();
  return (
    <div
      className="flex items-center gap-2 text-xs text-muted-foreground"
      data-voice-call-row={callId}
    >
      <PhoneIcon aria-hidden="true" className="size-3 shrink-0" />
      <span>{gt`Voice call`}</span>
      {threadRef !== null ? <CallLogMenu callId={callId} target={threadRef} /> : null}
    </div>
  );
}
