// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";

import {
  getResolvedTheme,
  getTheme,
  isTheme,
  resetThemeForTest,
  restoreTheme,
  setTheme,
  subscribeToTheme,
  THEME_STORAGE_KEY,
} from "./theme";

function installMockMatchMedia(initialMatches: boolean) {
  let matches = initialMatches;
  const listeners = new Set<() => void>();
  const mediaQueryList: MediaQueryList = {
    addEventListener: (
      _type: string,
      listener: EventListenerOrEventListenerObject,
    ) => {
      if (typeof listener === "function") listeners.add(listener as () => void);
    },
    addListener: () => undefined,
    dispatchEvent: () => true,
    get matches() {
      return matches;
    },
    media: "(prefers-color-scheme: dark)",
    onchange: null,
    removeEventListener: (
      _type: string,
      listener: EventListenerOrEventListenerObject,
    ) => {
      if (typeof listener === "function")
        listeners.delete(listener as () => void);
    },
    removeListener: () => undefined,
  };
  defineGlobalProperty(window, "matchMedia", {
    configurable: true,
    value: () => mediaQueryList,
  });
  return {
    setMatches(next: boolean) {
      matches = next;
      for (const listener of listeners) listener();
    },
  };
}

describe("theme state", () => {
  it("validates theme values", () => {
    expect(isTheme("light")).toBe(true);
    expect(isTheme("dark")).toBe(true);
    expect(isTheme("system")).toBe(true);
    expect(isTheme("sepia")).toBe(false);
    expect(isTheme(null)).toBe(false);
  });

  it("switches between light, dark, and system and persists to localStorage", () => {
    installMockMatchMedia(true);
    const notified = vi.fn();
    const unsubscribe = subscribeToTheme(notified);

    setTheme("light");
    expect(getTheme()).toBe("light");
    expect(getResolvedTheme()).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");

    setTheme("dark");
    expect(getTheme()).toBe("dark");
    expect(getResolvedTheme()).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");

    setTheme("system");
    expect(getTheme()).toBe("system");
    expect(getResolvedTheme()).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");
    expect(notified).toHaveBeenCalledTimes(3);

    unsubscribe();
  });

  it("restores stored theme or falls back to system for missing and invalid values", () => {
    installMockMatchMedia(true);

    localStorage.setItem(THEME_STORAGE_KEY, "light");
    restoreTheme();
    expect(getTheme()).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");

    resetThemeForTest();
    localStorage.setItem(THEME_STORAGE_KEY, "invalid-value");
    restoreTheme();
    expect(getTheme()).toBe("system");
    expect(getResolvedTheme()).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");

    resetThemeForTest();
    localStorage.removeItem(THEME_STORAGE_KEY);
    restoreTheme();
    expect(getTheme()).toBe("system");
    expect(getResolvedTheme()).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("follows system color-scheme changes only when theme is system", () => {
    const media = installMockMatchMedia(false);
    restoreTheme();
    expect(getTheme()).toBe("system");
    expect(document.documentElement.dataset.theme).toBe("light");

    media.setMatches(true);
    expect(getResolvedTheme()).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");

    setTheme("light");
    media.setMatches(false);
    media.setMatches(true);
    expect(getTheme()).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("syncs theme changes across tabs via storage events", () => {
    installMockMatchMedia(false);
    restoreTheme();
    expect(document.documentElement.dataset.theme).toBe("light");

    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: THEME_STORAGE_KEY,
        newValue: "dark",
      }),
    );
    expect(getTheme()).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");

    // Unrelated storage keys must not alter the active theme.
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "linger.language",
        newValue: "zh-CN",
      }),
    );
    expect(getTheme()).toBe("dark");

    // Clearing storage in another tab falls back to system.
    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(getTheme()).toBe("system");
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("tolerates restricted localStorage errors on read and write", () => {
    installMockMatchMedia(true);
    const throwingStorage = {
      clear: () => {
        throw new DOMException("Denied", "SecurityError");
      },
      getItem: () => {
        throw new DOMException("Denied", "SecurityError");
      },
      key: () => null,
      length: 0,
      removeItem: () => {
        throw new DOMException("Denied", "SecurityError");
      },
      setItem: () => {
        throw new DOMException("Denied", "SecurityError");
      },
    } satisfies Storage;
    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      value: throwingStorage,
    });

    expect(() => restoreTheme()).not.toThrow();
    expect(getTheme()).toBe("system");
    expect(document.documentElement.dataset.theme).toBe("dark");

    expect(() => setTheme("light")).not.toThrow();
    expect(getTheme()).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("runs the index.html pre-paint matchMedia fallback even when localStorage throws", () => {
    const html = readFileSync(
      resolve(import.meta.dirname, "../../index.html"),
      "utf8",
    );
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(match?.[1]).toBeTruthy();
    const runBootScript = new Function(match?.[1] ?? "");

    installMockMatchMedia(true);
    const throwingStorage = {
      clear: () => {
        throw new DOMException("Denied", "SecurityError");
      },
      getItem: () => {
        throw new DOMException("Denied", "SecurityError");
      },
      key: () => null,
      length: 0,
      removeItem: () => {
        throw new DOMException("Denied", "SecurityError");
      },
      setItem: () => {
        throw new DOMException("Denied", "SecurityError");
      },
    } satisfies Storage;
    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      value: throwingStorage,
    });

    expect(() => runBootScript()).not.toThrow();
    expect(document.documentElement.dataset.theme).toBe("dark");
  });
});
