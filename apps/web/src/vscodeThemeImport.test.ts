import { describe, expect, it } from "vite-plus/test";

import {
  getThemeColorsForMode,
  parseThemeFile,
  serializeThemeFile,
  themeColorToHex,
  THEME_FILE_VERSION,
} from "./themePalette";
import {
  pairVsCodeThemes,
  parseThemeImport,
  parseVsCodeThemeFile,
  resolveThemeLabelCollisions,
} from "./vscodeThemeImport";

function asHex(value: string): string {
  const hex = themeColorToHex(value);
  if (!hex) throw new Error(`Expected a theme color, received ${value}`);
  return hex;
}

function contrastRatio(first: string, second: string): number {
  const toChannels = (value: string) => {
    const hex = asHex(value).slice(1);
    return [0, 1, 2].map(
      (channel) => Number.parseInt(hex.slice(channel * 2, channel * 2 + 2), 16) / 255,
    );
  };
  const luminance = (value: string) =>
    toChannels(value)
      .map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
      .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index]!, 0);
  const lighter = Math.max(luminance(first), luminance(second));
  const darker = Math.min(luminance(first), luminance(second));
  return (lighter + 0.05) / (darker + 0.05);
}

const VSCODE_DARK = {
  name: "pierre-dark-soft",
  type: "dark",
  colors: {
    "editor.background": "#171717",
    "editor.foreground": "#d4d4d4",
    foreground: "#d4d4d4",
    "sideBar.background": "#101010",
    "sideBar.foreground": "#8a8a8a",
    "sideBar.border": "#1d1d1d",
    focusBorder: "#69b1ff",
    "button.background": "#69b1ff",
    "button.foreground": "#171717",
    "input.border": "#2c2c2c",
    "input.placeholderForeground": "#525252",
    "terminal.background": "#101010",
    "terminal.foreground": "#8a8a8a",
    "list.hoverBackground": "#1f3e5e59",
    "list.activeSelectionBackground": "#1f3e5e99",
  },
  tokenColors: [],
};

describe("theme import text", () => {
  it.each([
    '{ // line comment\n "name": "Test", "colors": { "editor.background": "#002b36" } }',
    '{ "name": "Test", "colors": { "editor.background": "#002b36", }, "tokenColors": [ { "scope": ["comment",], "settings": {}, }, ], }',
  ])("imports VS Code JSONC without changing conversion: %s", (source) => {
    const theme = parseThemeImport(source);
    expect(theme.label).toBe("Test");
    expect(theme.appearance).toBe("dark");
    expect(asHex(theme.colors.canvas)).toBe("#002b36");
  });

  it("preserves native T3 theme parsing and strict JSON syntax", () => {
    const nativeTheme = {
      version: THEME_FILE_VERSION,
      name: "Native theme",
      appearance: "dark",
      colors: { canvas: "#002b36" },
    };
    const source = JSON.stringify(nativeTheme);
    expect(parseThemeImport(source)).toEqual(parseThemeFile(nativeTheme));
    expect(() => parseThemeImport(source.replace("{", "{ /* native theme */"))).toThrow();
    expect(() => parseThemeImport(source.slice(0, -1) + ",}")).toThrow();
  });
});

describe("VS Code theme import", () => {
  it("carries the editor surfaces and accent across", () => {
    const theme = parseVsCodeThemeFile(VSCODE_DARK);
    expect(theme.label).toBe("Pierre Dark Soft");
    expect(theme.appearance).toBe("dark");
    expect(asHex(theme.colors.canvas)).toBe("#171717");
    expect(asHex(theme.colors.text)).toBe("#d4d4d4");
    expect(asHex(theme.colors.accent)).toBe("#69b1ff");
    expect(asHex(theme.colors.sidebar)).toBe("#101010");
    expect(asHex(theme.colors.terminalBackground)).toBe("#101010");
  });

  it("fills every role the file omits with a readable derived value", () => {
    const theme = parseVsCodeThemeFile(VSCODE_DARK);
    const colors = getThemeColorsForMode(theme, "dark")!;
    for (const value of Object.values(colors)) {
      expect(value).toMatch(/^oklch\(/);
    }
    expect(contrastRatio(colors.text, colors.canvas)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(colors.sidebarForeground, colors.sidebar)).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(colors.messageActionForeground, colors.messageAction),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("falls back to the editor background when the type is missing or odd", () => {
    const untyped = parseVsCodeThemeFile({
      name: "Untyped",
      colors: { "editor.background": "#fdfdfd", "editor.foreground": "#202020" },
    });
    expect(untyped.appearance).toBe("light");
    const hc = parseVsCodeThemeFile({
      name: "High contrast",
      type: "hc-light",
      colors: { "editor.background": "#ffffff" },
    });
    expect(hc.appearance).toBe("light");
  });

<<<<<<< HEAD
  it("keeps the theme's syntax colors with TextMate precedence", () => {
    const theme = parseVsCodeThemeFile({
      type: "dark",
      colors: { "editor.background": "#101820", "editor.foreground": "#aabbcc" },
      tokenColors: [
        { scope: "keyword", settings: { foreground: "#ff00ff" } },
        { scope: "keyword.control", settings: { foreground: "#ff0000" } },
        { scope: ["string", "source.ts comment"], settings: { foreground: "#00ff00" } },
        { scope: "comment", settings: { foreground: "#ffff0080", fontStyle: "italic bold" } },
        { scope: "markup.heading", settings: { fontStyle: "bold" } },
        { scope: "variable", settings: { fontStyle: "italic bold" } },
        { scope: "variable.parameter", settings: { fontStyle: "" } },
      ],
    });
    expect(theme.syntax?.dark).toMatchObject({
      keyword: { color: "#ff0000" },
      operator: { color: "#ff00ff" },
      string: { color: "#00ff00" },
      comment: { color: "#888c10", font_style: "italic", font_weight: 700 },
      foreground: { color: "#aabbcc" },
    });
    expect(theme.syntax?.dark?.title).toEqual({ font_weight: 700 });
    expect(theme.syntax?.dark?.variable).toEqual({ font_style: "italic", font_weight: 700 });
    expect(theme.syntax?.dark?.["variable.parameter"]).toEqual({
      font_style: "normal",
      font_weight: 400,
    });
    expect(parseThemeFile(JSON.parse(serializeThemeFile(theme))).syntax).toEqual(theme.syntax);
  });

||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
  it.each([
    ["dark", "#282828"],
    ["light", "#ffffff"],
  ] as const)(
    "keeps a dim status color's hue on a %s canvas instead of replacing it",
    (type, canvas) => {
      const theme = parseVsCodeThemeFile({
        name: "Gruvbox",
        type,
        colors: {
          "editor.background": canvas,
          "editorError.foreground": "#fb4934",
          "editorWarning.foreground": "#b57614",
        },
      });
      for (const [role, source] of [
        ["error", "#fb4934"],
        ["warning", "#b57614"],
      ] as const) {
        const imported = oklchParts(theme.colors[role]);
        expect(contrastRatio(theme.colors[role], theme.colors.canvas)).toBeGreaterThanOrEqual(4.5);
        expect(imported.chroma).toBeGreaterThan(0.1);
        // 8-bit sRGB can only approximate the source hue at the new lightness.
        expect(
          Math.abs(imported.hue - oklchParts(toCanonicalThemeColor(source)!).hue),
        ).toBeLessThan(2);
      }
    },
  );

  it("keeps the derived status color when the file hides its own", () => {
    const theme = parseVsCodeThemeFile({
      name: "Hidden squiggles",
      type: "dark",
      colors: { "editor.background": "#101010", "editorError.foreground": "#ff000000" },
    });
    expect(oklchParts(theme.colors.error).chroma).toBeGreaterThan(0.1);
  });

  it("stays readable when the file replaces a surface but not its foreground", () => {
    const theme = parseVsCodeThemeFile({
      name: "Split",
      type: "dark",
      colors: {
        "editor.background": "#101010",
        "editor.foreground": "#f5f5f5",
        "sideBar.background": "#fafafa",
        "terminal.background": "#fbfbfb",
      },
    });
    expect(asHex(theme.colors.sidebar)).toBe("#fafafa");
    expect(
      contrastRatio(theme.colors.sidebarForeground, theme.colors.sidebar),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(theme.colors.terminalForeground, theme.colors.terminalBackground),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("reads wide-gamut color() notation", () => {
    const theme = parseVsCodeThemeFile({
      name: "Vibrant",
      type: "dark",
      colors: {
        "editor.background": "color(display-p3 0.039216 0.039216 0.039216)",
        "editor.foreground": "color(display-p3 0.980392 0.980392 0.980392)",
        focusBorder: "color(display-p3 0.308664 0.645271 1.000000)",
        "editor.selectionBackground": "color(display-p3 0.308664 0.645271 1.000000 / 0.300000)",
      },
    });
    expect(asHex(theme.colors.canvas)).toMatch(/^#0[89ab]/);
    expect(asHex(theme.colors.text)).toMatch(/^#f[a-f0-9]/);
    const accent = asHex(theme.colors.accent);
    const [red, green, blue] = [1, 3, 5].map((index) =>
      Number.parseInt(accent.slice(index, index + 2), 16),
    ) as [number, number, number];
    expect(blue).toBeGreaterThan(200);
    expect(blue).toBeGreaterThan(red);
    expect(green).toBeGreaterThan(red);
  });

=======
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
  it("pairs light and dark files from one family into dual-mode themes", () => {
    const make = (name: string, type: "light" | "dark") =>
      parseVsCodeThemeFile({
        name,
        type,
        colors: {
          "editor.background": type === "dark" ? "#101014" : "#fdfdfd",
          "editor.foreground": type === "dark" ? "#e6e6e6" : "#1f1f1f",
          focusBorder: "#69b1ff",
        },
      });
    const themes = pairVsCodeThemes([
      make("github-dark", "dark"),
      make("github-light", "light"),
      make("github-dark-colorblind", "dark"),
      make("github-light-colorblind", "light"),
      make("github-dark-dimmed", "dark"),
    ]);

    const labels = themes.map((theme) => theme.label);
    expect(labels).toEqual(["Github", "Github Colorblind", "Github Dark Dimmed"]);
    const github = themes[0]!;
    expect(github.appearance).toBe("light");
    expect(getThemeColorsForMode(github, "dark")).not.toBeNull();
    expect(asHex(getThemeColorsForMode(github, "dark")!.canvas)).toBe("#101014");
    expect(asHex(github.colors.canvas)).toBe("#fdfdfd");
    expect(getThemeColorsForMode(themes[2]!, "light")).toBeNull();
  });

  it("tells same-named variants apart by their file names", () => {
    // Both Dracula theme files declare the same internal name.
    const css = ".app { outline: 1px solid red; }";
    const dracula = (bg: string) => ({
      ...parseVsCodeThemeFile({
        name: "Dracula",
        type: "dark",
        colors: { "editor.background": bg, "editor.foreground": "#f8f8f2" },
      }),
      css,
    });
    const themes = resolveThemeLabelCollisions([
      { theme: dracula("#282a36"), sourceName: "dracula.json" },
      { theme: dracula("#22232e"), sourceName: "dracula-soft.json" },
    ]);
    expect(themes.map((theme) => theme.label)).toEqual(["Dracula", "Dracula Soft"]);
    expect(themes.map((theme) => theme.id)).toEqual(["dracula", "dracula-soft"]);
    expect(themes.map((theme) => theme.css)).toEqual([css, css]);
    const numbered = resolveThemeLabelCollisions([
      { theme: dracula("#282a36") },
      { theme: dracula("#22232e") },
    ]);
    expect(numbered.map((theme) => theme.label)).toEqual(["Dracula", "Dracula 2"]);
    expect(numbered.map((theme) => theme.css)).toEqual([css, css]);
  });
});
