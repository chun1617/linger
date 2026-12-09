export const THEMES = ["light", "dark", "system"] as const;

export type Theme = (typeof THEMES)[number];

export type ResolvedTheme = Exclude<Theme, "system">;

export const THEME_STORAGE_KEY = "linger.theme";

const SYSTEM_DARK_QUERY = "(prefers-color-scheme: dark)";

const listeners = new Set<() => void>();

let theme: Theme = "system";
let teardownListeners: (() => void) | undefined;

export function isTheme(value: unknown): value is Theme {
  return THEMES.some((candidate) => candidate === value);
}

export function getTheme(): Theme {
  return theme;
}

export function getResolvedTheme(): ResolvedTheme {
  return resolveTheme(theme);
}

export function subscribeToTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function prefersDark(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(SYSTEM_DARK_QUERY).matches
  );
}

function resolveTheme(candidate: Theme): ResolvedTheme {
  if (candidate !== "system") return candidate;
  return prefersDark() ? "dark" : "light";
}

function storedTheme(): Theme | undefined {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    return isTheme(stored) ? stored : undefined;
  } catch {
    return undefined;
  }
}

function applyResolvedTheme(resolved: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = resolved;
}

function showTheme(candidate: Theme): void {
  theme = candidate;
  applyResolvedTheme(resolveTheme(candidate));
  for (const listener of listeners) listener();
}

export function setTheme(candidate: Theme): void {
  showTheme(candidate);
  try {
    localStorage.setItem(THEME_STORAGE_KEY, candidate);
  } catch {
    // Session theme holds even when storage is unavailable.
  }
}

export function restoreTheme(): void {
  if (typeof window === "undefined") return;
  if (!teardownListeners) {
    const mediaQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia(SYSTEM_DARK_QUERY)
        : undefined;
    const handleMediaChange = () => {
      if (theme === "system") showTheme("system");
    };
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== THEME_STORAGE_KEY) return;
      showTheme(storedTheme() ?? "system");
    };
    mediaQuery?.addEventListener("change", handleMediaChange);
    window.addEventListener("storage", handleStorage);
    teardownListeners = () => {
      mediaQuery?.removeEventListener("change", handleMediaChange);
      window.removeEventListener("storage", handleStorage);
    };
  }
  showTheme(storedTheme() ?? "system");
}

export function resetThemeForTest(): void {
  teardownListeners?.();
  teardownListeners = undefined;
  theme = "system";
  if (typeof document !== "undefined") {
    delete document.documentElement.dataset.theme;
  }
  for (const listener of listeners) listener();
}
