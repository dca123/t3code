import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { resolveThemeAppearance, resolveThemeHalf, threadLightPalette } from "../themePalette";
import { useThreadLightMode } from "../threadLightMode";
import { useTheme } from "./useTheme";

export function useThreadLightPalette(threadRef: ScopedThreadRef | null) {
  const lit = useThreadLightMode(threadRef);
  const { theme, themeHalves, resolvedTheme } = useTheme();
  if (!lit || resolvedTheme !== "dark") return null;
  if (resolveThemeAppearance(theme, false, false, "light", themeHalves) !== "light") return null;
  return threadLightPalette(resolveThemeHalf(theme, themeHalves, "light"));
}
