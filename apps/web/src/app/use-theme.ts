import { useSyncExternalStore } from "react";

import {
  getResolvedTheme,
  getTheme,
  subscribeToTheme,
  type ResolvedTheme,
  type Theme,
} from "./theme";

export interface ThemeState {
  readonly resolvedTheme: ResolvedTheme;
  readonly theme: Theme;
}

export function useTheme(): ThemeState {
  const theme = useSyncExternalStore(subscribeToTheme, getTheme, getTheme);
  const resolvedTheme = useSyncExternalStore(
    subscribeToTheme,
    getResolvedTheme,
    getResolvedTheme,
  );
  return { resolvedTheme, theme };
}
