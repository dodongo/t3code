import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";
import { TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "../../appearanceFonts";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { TypographySection } from "./TypographySettings";

const state = vi.hoisted(() => ({ searchTargetId: null as string | null }));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => DEFAULT_UNIFIED_SETTINGS) as never,
  useUpdateScopedSettings: (() => vi.fn()) as never,
}));
// The previews mount Ghostty and Shiki, which this test does not exercise.
vi.mock(import("./SettingsFontPreviews"), () => ({
  CodeFontPreview: () => <div />,
  PromptFontPreview: () => <div />,
  TerminalFontPreview: () => <div />,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  useSettingsSearchTargetId: () => state.searchTargetId,
}));

function setup(searchTargetId: string | null) {
  state.searchTargetId = searchTargetId;
  removeLocalStorageItem(TYPOGRAPHY_ADVANCED_STORAGE_KEY);
  return { [Symbol.dispose]: () => removeLocalStorageItem(TYPOGRAPHY_ADVANCED_STORAGE_KEY) };
}

describe("TypographySection", () => {
  it("only intercepts Escape when discarding a draft", async () => {
    using _storage = setup(null);
    await using screen = await render(<TypographySection />);
    const input = screen.getByRole("textbox", { name: "Interface font family" });
    const dispatchEscape = async () => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      let propagated = false;
      const onDocumentKeyDown = (received: KeyboardEvent) => {
        if (received === event) propagated = true;
      };
      document.addEventListener("keydown", onDocumentKeyDown);
      try {
        await act(() => input.element().dispatchEvent(event));
      } finally {
        document.removeEventListener("keydown", onDocumentKeyDown);
      }
      return { defaultPrevented: event.defaultPrevented, propagated };
    };

    await expect.element(input).toHaveValue(DEFAULT_UNIFIED_SETTINGS.fontFamilySans);
    expect(await dispatchEscape()).toEqual({ defaultPrevented: false, propagated: true });

    await input.fill("Noto Sans");
    expect(await dispatchEscape()).toEqual({ defaultPrevented: true, propagated: false });
    await expect.element(input).toHaveValue(DEFAULT_UNIFIED_SETTINGS.fontFamilySans);

    expect(await dispatchEscape()).toEqual({ defaultPrevented: false, propagated: true });
  });
});
