import { useEffect, useState, type RefObject } from "react";
import { createPortal, flushSync } from "react-dom";
import { msg, useGT, useMessages } from "gt-react";
import { SearchIcon } from "lucide-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { ProjectFavicon } from "../ProjectFavicon";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { readingIdentity } from "../chat/readingIdentity";
import { useStandingAgents } from "../standingAgents";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebar } from "../ui/sidebar";
import { RelativeTimeLabel } from "./SidebarThreadRow";

type Thread = EnvironmentThreadShell;
interface PeekProps {
  standing: readonly Thread[];
  recentGroups: readonly (readonly Thread[])[];
  project: (thread: Thread) => EnvironmentProject | undefined;
  environment: (thread: Thread) => string | undefined;
  search: RefObject<HTMLInputElement | null>;
  select: (thread: Thread) => void;
  current: (thread: Thread) => boolean;
}

export function SidebarPeek(props: PeekProps) {
  const { open, isMobile } = useSidebar();
  return open || isMobile ? null : <EdgeGesture {...props} />;
}

function EdgeGesture(props: PeekProps) {
  const [y, setY] = useState<number | null>(null);
  const visible = y !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Listen outside the inert, collapsed sidebar without rendering on pointer movement.
  useEffect(() => {
    const dismiss = () => setY(null);
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismiss();
    };
    let start: PointerEvent | undefined;
    let midpoint: PointerEvent | undefined;
    const move = (event: PointerEvent) => {
      if (event.pointerType !== "mouse" || event.buttons) {
        start = midpoint = undefined;
        return;
      }
      if (start && event.timeStamp - start.timeStamp > 130) {
        start = midpoint;
        midpoint = undefined;
      }
      if (!start || event.timeStamp - start.timeStamp > 130 || event.clientX > start.clientX) {
        start = event;
        midpoint = undefined;
        return;
      }
      const elapsed = event.timeStamp - start.timeStamp;
      const distance = start.clientX - event.clientX;
      if (event.clientX > 6) {
        if (!midpoint && elapsed >= 65) midpoint = event;
        return;
      }
      const horizontal = distance > Math.abs(event.clientY - start.clientY);
      start = undefined;
      if (!horizontal || distance < 65 || distance < elapsed || event.clientY < 44) return;
      if (
        isCommandPaletteOpen() ||
        isModelPickerOpen() ||
        document.querySelector('[aria-modal="true"], [role="menu"]')
      )
        return;
      setY(event.clientY);
    };
    if (!visible) window.addEventListener("pointermove", move, { passive: true });
    else {
      window.addEventListener("blur", dismiss);
      window.addEventListener("keydown", key);
      document.documentElement.addEventListener("pointerleave", dismiss);
    }
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("keydown", key);
      document.documentElement.removeEventListener("pointerleave", dismiss);
    };
  }, [visible]);
  return y === null
    ? null
    : createPortal(<PeekPanel {...props} y={y} close={() => setY(null)} />, document.body);
}

function PeekPanel({
  standing,
  recentGroups,
  project,
  environment,
  search,
  select,
  current,
  y,
  close,
}: PeekProps & { y: number; close: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const homes = useStandingAgents();
  const { setOpen } = useSidebar();
  const recent = recentGroups
    .flat()
    .filter((thread) => !current(thread))
    .map((thread) => ({ thread, time: resolveThreadActivityTimestamp(thread) }))
    .sort((a, b) => (b.time ?? "").localeCompare(a.time ?? ""))
    .slice(0, 3)
    .map((row) => ({ ...row, workspace: project(row.thread) }));
  const top = Math.max(44, y - 32);
  const choose = (thread: Thread) => {
    close();
    select(thread);
  };
  return (
    <aside
      data-desk-peek=""
      className="fixed left-0 z-50 w-[17rem] overflow-y-auto rounded-r-2xl border border-l-0 border-sidebar-border bg-sidebar p-2 text-sidebar-foreground shadow-xl"
      style={{
        top,
        transform: `translateY(min(0px, calc(100dvh - ${top}px - 100%)))`,
        maxHeight: "calc(100dvh - 48px)",
      }}
      onPointerLeave={close}
    >
      <div className="flex items-center gap-2 px-1">
        <div className="flex min-w-0 flex-1 gap-3 overflow-x-auto p-1">
          {standing.map((thread) => (
            <SharedTooltipTrigger
              key={`${thread.environmentId}:${thread.id}`}
              label={thread.title}
              side="bottom"
              render={
                <button
                  type="button"
                  aria-label={thread.title}
                  className="size-9 shrink-0 rounded-full ring-sidebar-foreground/60 hover:ring-2 hover:ring-offset-2 hover:ring-offset-sidebar"
                  data-peek-portrait={readingIdentity(
                    thread.title,
                    homes.get(thread.environmentId)?.get(thread.id),
                  )}
                  onClick={() => choose(thread)}
                />
              }
            />
          ))}
        </div>
        <button
          type="button"
          className="rounded-md p-2 hover:bg-sidebar-row-hover"
          aria-label={gt`Search threads`}
          onClick={() => {
            flushSync(() => {
              close();
              setOpen(true);
            });
            search.current?.focus();
          }}
        >
          <SearchIcon className="size-4" />
        </button>
      </div>
      {recent.length > 0 && (
        <div className="mx-2 mt-3 mb-1 flex items-center gap-2 font-mono text-3xs font-semibold tracking-widest text-sidebar-muted-foreground uppercase after:h-px after:grow after:bg-sidebar-border">
          {m(msg("Recent Threads"))}
        </div>
      )}
      {recent.map(({ thread, time, workspace }) => (
        <button
          type="button"
          key={`${thread.environmentId}:${thread.id}`}
          className="block w-full rounded-lg px-2 py-1.5 text-left text-sm hover:bg-sidebar-row-hover"
          onClick={() => choose(thread)}
        >
          <span className="flex items-baseline justify-between gap-2">
            <span className="truncate font-medium">{thread.title}</span>
            <span className="shrink-0 text-2xs text-sidebar-muted-foreground">
              <RelativeTimeLabel timestamp={time} />
            </span>
          </span>
          <span className="mt-0.5 flex justify-between gap-2 text-2xs text-sidebar-muted-foreground">
            <span className="flex min-w-0 items-center gap-1.5">
              {workspace && !workspace.isScratch && (
                <ProjectFavicon project={workspace} className="size-3.5 shrink-0" />
              )}
              <span className="truncate">
                {workspace && !workspace.isScratch ? workspace.title : gt`No project`}
              </span>
            </span>
            <span className="truncate">{environment(thread)}</span>
          </span>
        </button>
      ))}
    </aside>
  );
}
