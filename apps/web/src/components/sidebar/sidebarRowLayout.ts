import {
  type SidebarRowToken,
  type SidebarRowLayout,
  type StoredSidebarRowLayout,
  resolveSidebarRowLayout as resolveLayout,
  storedSidebarRowLayout as storeLayout,
  isDefaultSidebarRowLayout as isDefault,
} from "@t3tools/client-runtime/thread-row-layout";

const deskLayout = {
  top: ["title", "spacer", "time"],
  middle: [],
  bottom: [
    "projectIcon",
    "projectName",
    "spacer",
    "environment:wide",
    "terminals",
    "subagents",
    "pullRequest",
    "issues",
  ],
  hidden: ["agents", "branch:wide"],
};
export const resolveSidebarRowLayout = (stored: StoredSidebarRowLayout) =>
  resolveLayout(
    stored,
    [stored.top, stored.middle, stored.bottom, stored.hidden].some((line) => line?.length)
      ? undefined
      : deskLayout,
  );
export const DEFAULT_SIDEBAR_ROW_LAYOUT = resolveSidebarRowLayout({});
export const storedSidebarRowLayout = (layout: SidebarRowLayout) => storeLayout(layout, deskLayout);
export const isDefaultSidebarRowLayout = (layout: SidebarRowLayout) =>
  isDefault(layout, deskLayout);

export * from "@t3tools/client-runtime/thread-row-layout";

const SHARED_TEXT_CLASS_NAME = "min-w-0 max-w-max basis-0 grow-[100]";

/**
 * Text items split a crowded line evenly and give back what they don't need, so a short branch
 * keeps its full width beside a long project name. Spacers get only what the text leaves over.
 */
export function sidebarRowItemFlexClassName(token: SidebarRowToken, titleStretches: boolean) {
  switch (token.id) {
    case "spacer":
      return "min-w-0 flex-1";
    case "title":
      // A crowded line still leaves the title a few characters.
      return titleStretches
        ? "min-w-12 basis-0 grow-[100]"
        : "min-w-12 max-w-max basis-0 grow-[100]";
    case "projectName":
      return SHARED_TEXT_CLASS_NAME;
    case "branch":
    case "environment":
      return token.form === "compact" ? "shrink-0" : SHARED_TEXT_CLASS_NAME;
    default:
      return "shrink-0";
  }
}
