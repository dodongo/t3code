import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { UsageBudgetStatus } from "@t3tools/contracts/usageBudget";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ComposerUsageMeters } from "./ComposerUsageMeters";

const budget = (hourCostUsd: number): UsageBudgetStatus => ({
  state: "normal",
  hour: { costUsd: hourCostUsd, softLimitUsd: 27, hardLimitUsd: 30 },
  day: {
    costUsd: 127.33,
    softLimitUsd: 180,
    hardLimitUsd: 200,
    resetsAt: "2026-11-19T05:00:00.000Z",
  },
  overrideUntil: null,
  cacheHitPercent: 97.56,
});

const contextWindow: ContextWindowSnapshot = {
  usedTokens: 9_600,
  totalProcessedTokens: null,
  maxTokens: 272_000,
  inputTokens: null,
  cachedInputTokens: null,
  outputTokens: null,
  reasoningOutputTokens: null,
  lastUsedTokens: null,
  lastInputTokens: null,
  lastCachedInputTokens: null,
  lastOutputTokens: null,
  lastReasoningOutputTokens: null,
  toolUses: null,
  durationMs: null,
  compactsAutomatically: true,
  autoCompactThreshold: 250_808,
  cost: null,
  remainingTokens: 262_400,
  usedPercentage: 3.5,
  remainingPercentage: 96.5,
  updatedAt: "2026-11-18T19:00:00.000Z",
};

describe("ComposerUsageMeters", () => {
  it("accepts budget payloads both with and without cost coverage", () => {
    const legacy = budget(16.91);
    const withCoverage = {
      ...legacy,
      hour: { ...legacy.hour, coverage: "partial" },
      day: { ...legacy.day, coverage: "unavailable" },
    };
    const decode = Schema.decodeUnknownSync(UsageBudgetStatus);
    expect(decode(legacy)).toEqual(legacy);
    expect(decode(withCoverage)).toEqual(withCoverage);
  });

  it("shows the session context window and cache rate before hour and day spend", async () => {
    await using screen = await render(
      <ComposerUsageMeters
        contextWindow={contextWindow}
        cacheHitPercent={94.2}
        budget={budget(16.91)}
      />,
    );
    await expect.element(screen.getByLabelText("Context: 4% used")).toBeVisible();
    await expect.element(screen.getByLabelText("Cache: 94%")).toBeVisible();
    await expect.element(screen.getByLabelText("Hour: $17/$30")).toBeInTheDocument();
    await expect.element(screen.getByLabelText("Today: $127/$200")).toBeInTheDocument();
    const labels = [...screen.container.querySelectorAll("[aria-label]")].map((node) =>
      node.getAttribute("aria-label"),
    );
    expect(labels).toEqual(["Context: 4% used", "Cache: 94%", "Hour: $17/$30", "Today: $127/$200"]);
    expect(screen.container.textContent).toBe("9.6k/272k94%cachehrday");
  });

  it("opens a capped window's details from the keyboard", async () => {
    await using screen = await render(
      <ComposerUsageMeters contextWindow={null} cacheHitPercent={null} budget={budget(16.91)} />,
    );
    screen.container.querySelector<HTMLElement>('[aria-label="Hour: $17/$30"]')?.focus();
    await userEvent.tab({ shift: true });
    await userEvent.tab();
    await expect.element(screen.getByLabelText("Hour: $17/$30")).toHaveFocus();
    await expect.element(page.getByText("Last 60 minutes: $16.91 of $30.00")).toBeVisible();
    await expect.element(page.getByText("Warns at $27.00")).toBeVisible();
    await expect
      .element(
        page.getByText(
          "Estimated API cost for providers enabled in Usage on this server, not your actual bill.",
        ),
      )
      .toBeVisible();
  });

  it("warns on both meters when the last known limits are stale", async () => {
    await using screen = await render(
      <ComposerUsageMeters
        contextWindow={null}
        cacheHitPercent={null}
        budget={{ ...budget(16.91), limitsStale: true }}
      />,
    );
    for (const label of ["Hour: $17/$30, stale limits", "Today: $127/$200, stale limits"]) {
      const meter = screen.getByRole("group", { name: label });
      await expect.element(meter).toBeVisible();
      expect(meter.element().querySelector("svg.text-warning-foreground")).toBeVisible();
    }
  });

  it("marks a partial estimate next to the bar and explains it on keyboard focus", async () => {
    const status = budget(16.91);
    const hour = { ...status.hour, coverage: "partial" as const };
    await using screen = await render(
      <ComposerUsageMeters
        contextWindow={null}
        cacheHitPercent={null}
        budget={{ ...status, hour }}
      />,
    );
    const meter = screen.getByRole("group", { name: "Hour: $17/$30, partial estimate" });
    await expect.element(meter).toBeVisible();
    expect(meter.element().querySelector("svg.text-warning-foreground")).toBeVisible();
    expect(meter.element().querySelector(".w-5")).not.toBeNull();
    expect(meter.element().textContent).toBe("hr");
    screen.container.querySelector<HTMLElement>('[aria-label="Today: $127/$200"]')?.focus();

    await userEvent.tab({ shift: true });
    await expect.element(meter).toHaveFocus();
    await expect.element(page.getByText("Last 60 minutes: $16.91 of $30.00")).toBeVisible();
    await expect.element(page.getByText("Warns at $27.00")).toBeVisible();
    await expect
      .element(page.getByText("Some usage is missing or unpriced. See Usage for details."))
      .toBeVisible();
  });

  it("shows a keyboard-accessible unavailable warning instead of a zero-cost bar", async () => {
    const status = budget(16.91);
    const day = { ...status.day, costUsd: 0, coverage: "unavailable" as const };
    await using screen = await render(
      <ComposerUsageMeters
        contextWindow={null}
        cacheHitPercent={null}
        budget={{ ...status, day }}
      />,
    );
    const meter = screen.getByRole("group", { name: "Today: cost estimate unavailable" });
    await expect.element(meter).toBeVisible();
    expect(meter.element().querySelector("svg.text-warning-foreground")).toBeVisible();
    expect(meter.element().querySelector(".w-5")).toBeNull();
    expect(meter.element().textContent).toBe("day");

    screen.container.querySelector<HTMLElement>('[aria-label="Hour: $17/$30"]')?.focus();
    await userEvent.tab();
    await expect.element(meter).toHaveFocus();
    await expect.element(page.getByText("Today: cost estimate unavailable")).toBeVisible();
    await expect.element(page.getByText("Hard limit: $200.00")).toBeVisible();
    await expect.element(page.getByText(/^Resets /)).toBeVisible();
    await expect.element(page.getByText("See Usage for details.")).toBeVisible();
  });

  it("keeps session meters but never shows a price when the budget read fails", async () => {
    await using screen = await render(
      <ComposerUsageMeters
        contextWindow={contextWindow}
        cacheHitPercent={94.2}
        budget="unavailable"
      />,
    );
    const meter = screen.getByRole("group", { name: "Cost: cost estimate unavailable" });
    await expect.element(screen.getByLabelText("Context: 4% used")).toBeVisible();
    await expect.element(meter).toBeVisible();
    expect(screen.container.textContent).not.toContain("$");
    screen.container.querySelector<HTMLElement>('[aria-label="Cache: 94%"]')?.focus();
    await userEvent.tab();
    await expect.element(meter).toHaveFocus();
    await expect
      .element(
        page.getByText("Could not read the usage budget. Check Usage and the server settings."),
      )
      .toBeVisible();
  });

  it("fills a window with a zero limit as exceeded", async () => {
    await using screen = await render(
      <ComposerUsageMeters
        contextWindow={null}
        cacheHitPercent={null}
        budget={{ ...budget(0), hour: { costUsd: 0, softLimitUsd: 0, hardLimitUsd: 0 } }}
      />,
    );
    const fill = screen.container.querySelector<HTMLElement>(
      '[aria-label="Hour: $0.00/$0.00"] .bg-error',
    );
    expect(fill?.style.width).toBe("max(100%, 6px)");
  });

  it.each([
    [200, 4, "8.33", 48],
    [240, 12, "10.00", 100],
  ] as const)(
    "paces the hour against a $%i day without imposing a limit",
    async (daily, costUsd, pace, percent) => {
      const status = budget(costUsd);
      await using screen = await render(
        <ComposerUsageMeters
          contextWindow={null}
          cacheHitPercent={null}
          budget={{
            ...status,
            hour: { costUsd, hardLimitUsd: null, softLimitUsd: null },
            day: { ...status.day, costUsd: daily / 2, hardLimitUsd: daily },
          }}
        />,
      );
      expect(screen.container.textContent).toBe("hrday");
      const hour = screen.container.querySelector<HTMLElement>('[aria-label^="Hour:"]')!;
      expect(hour.querySelector<HTMLElement>(".bg-muted-foreground")?.style.width).toBe(
        `max(${percent}%, 6px)`,
      );
      expect(
        screen.container.querySelector<HTMLElement>('[aria-label^="Today:"] .bg-muted-foreground')
          ?.style.width,
      ).toBe("max(50%, 6px)");
      hour.focus();
      await expect
        .element(page.getByText(`Hourly pace: $${pace} (daily budget divided by 24, not a limit).`))
        .toBeVisible();
    },
  );

  it("shows spend as text when neither window has a limit", async () => {
    const unlimited = budget(16.91);
    await using screen = await render(
      <ComposerUsageMeters
        contextWindow={null}
        cacheHitPercent={null}
        budget={{
          ...unlimited,
          day: { ...unlimited.day, hardLimitUsd: null },
          hour: { costUsd: 16.91, softLimitUsd: null, hardLimitUsd: null },
        }}
      />,
    );
    await expect.element(screen.getByLabelText("Hour: $17").getByText("$17")).toBeVisible();
    await expect.element(screen.getByLabelText("Hour: $17").getByText("hr")).toBeVisible();
  });

  it("colors a window that passed its soft limit and omits cache when the session has none", async () => {
    await using screen = await render(
      <ComposerUsageMeters contextWindow={null} cacheHitPercent={null} budget={budget(28)} />,
    );
    expect(
      screen.container.querySelector('[aria-label="Hour: $28/$30"] .bg-warning'),
    ).not.toBeNull();
    expect(screen.container.querySelector('[aria-label^="Cache:"]')).toBeNull();
  });

  it("shows nothing without a context window, session cache rate, or budget", async () => {
    await using screen = await render(
      <ComposerUsageMeters contextWindow={null} cacheHitPercent={null} budget={null} />,
    );
    expect(screen.container.textContent).toBe("");
  });
});
