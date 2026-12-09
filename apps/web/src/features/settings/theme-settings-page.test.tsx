import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";

import { restoreTheme, THEME_STORAGE_KEY } from "@/app/theme";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AccountSettingsPage } from "./account-settings-page";
import { SettingsLayout } from "./settings-page";

const chinese = zhCN.settings;

describe("Color theme settings in General preferences", () => {
  it("offers Light, Dark, and System options with System selected by default", async () => {
    renderGeneralSettings();
    const select = await screen.findByRole("combobox", {
      name: "Color theme",
    });
    expect(select).toHaveValue("system");
    expect(select).toHaveTextContent("System");

    fireEvent.click(select);
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "Light",
      "Dark",
      "System",
    ]);
  });

  it("updates document data-theme and localStorage immediately when changed", async () => {
    renderGeneralSettings();

    await chooseTheme("Color theme", "Dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(screen.getByRole("combobox", { name: "Color theme" })).toHaveValue(
      "dark",
    );

    await chooseTheme("Color theme", "Light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(screen.getByRole("combobox", { name: "Color theme" })).toHaveValue(
      "light",
    );
  });

  it("remains visible in local desktop mode when credentials are hidden", async () => {
    defineGlobalProperty(window, "lingerDesktop", {
      configurable: true,
      value: {
        localServer: { owned: async () => true },
      },
    });
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    restoreTheme();

    renderGeneralSettings();
    const select = await screen.findByRole("combobox", {
      name: "Color theme",
    });
    expect(select).toBeVisible();
    expect(select).toHaveValue("dark");
  });

  it("renders Change cover with an opaque surface tone instead of bg-transparent", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    restoreTheme();

    renderGeneralSettings();
    const changeCover = await screen.findByRole("button", {
      name: "Change cover",
    });
    expect(changeCover).toHaveClass("bg-app-surface");
    expect(changeCover).not.toHaveClass("bg-transparent");
  });

  it("renders localized labels when switched to Simplified Chinese", async () => {
    await setLanguage("zh-CN");
    renderGeneralSettings();

    const select = await screen.findByRole("combobox", {
      name: chinese.colorTheme,
    });
    expect(select).toHaveTextContent(chinese.themeSystem);
    expect(screen.getByText(chinese.colorThemeHint)).toBeVisible();

    fireEvent.click(select);
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      chinese.themeLight,
      chinese.themeDark,
      chinese.themeSystem,
    ]);
  });
});

async function chooseTheme(label: string, name: string) {
  fireEvent.click(await screen.findByRole("combobox", { name: label }));
  fireEvent.click(await screen.findByRole("option", { name }));
}

function renderGeneralSettings() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={createTestTeamHubRuntime()}>
        <RouterProvider
          router={createMemoryRouter(
            [
              {
                children: [
                  { element: <AccountSettingsPage />, path: "general" },
                ],
                element: <SettingsLayout />,
                path: "/t/:tenantId/settings",
              },
            ],
            { initialEntries: ["/t/tenant-northstar/settings/general"] },
          )}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}
