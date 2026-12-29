import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type { UsageBudgetStatus, UsageBudgetWindow } from "@t3tools/contracts/usageBudget";
import { useGT } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  useContextWindowMeter,
  UsageBar,
  usageValueTone,
  type UsageTone,
} from "./ThreadDetailsUsage";

export type ComposerUsageBudget = UsageBudgetStatus | "unavailable" | null;

/** The thread's context window and cache rate beside the server's estimated API cost. */
export function ComposerUsageMeters({
  contextWindow,
  cacheHitPercent,
  budget,
}: {
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly cacheHitPercent: number | null;
  readonly budget: ComposerUsageBudget;
}) {
  const gt = useGT();
  if (contextWindow === null && cacheHitPercent === null && budget === null) return null;
  return (
    <div data-chat-composer-usage="true" className="flex shrink-0 items-center text-xs">
      {contextWindow !== null ? <ContextMeter usage={contextWindow} /> : null}
      {cacheHitPercent !== null ? <CacheMeter percent={cacheHitPercent} /> : null}
      {budget === "unavailable" ? (
        <Meter
          label={gt`Cost`}
          fill={null}
          tone={null}
          showWarning
          value={gt`Cost`}
          ariaValue={gt`cost estimate unavailable`}
          tooltip={gt`Could not read the usage budget. Check Usage and the server settings.`}
        />
      ) : budget !== null ? (
        <BudgetMeters budget={budget} />
      ) : null}
    </div>
  );
}

function ContextMeter({ usage }: { readonly usage: ContextWindowSnapshot }) {
  const gt = useGT();
  const meter = useContextWindowMeter(usage);
  return (
    <Meter
      label={gt`Context`}
      fill={meter.fill}
      tone={meter.tone}
      tick={meter.tick}
      value={meter.value.replaceAll(" ", "")}
      ariaValue={meter.ariaValue}
      tooltip={meter.tooltip}
    />
  );
}

function CacheMeter({ percent }: { readonly percent: number }) {
  const gt = useGT();
  const formatted = percent.toFixed(1);
  return (
    <Meter
      label={gt`Cache`}
      unit={gt`cache`}
      fill={null}
      tone={null}
      value={`${Math.round(percent)}%`}
      tooltip={
        <>
          <span className="text-foreground">
            {gt`Cache: ${{ percent: formatted }}% of this session's prompt tokens`}
          </span>
          <span className="text-muted-foreground">{gt`Current session`}</span>
        </>
      }
    />
  );
}

function BudgetMeters({ budget }: { readonly budget: UsageBudgetStatus }) {
  const gt = useGT();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const override =
    budget.overrideUntil !== null ? (
      <span className="text-muted-foreground">
        {gt`Limits overridden until ${{
          time: formatUpcomingTimestamp(budget.overrideUntil, timestampFormat, now),
        }}`}
      </span>
    ) : null;
  return (
    <>
      <SpendMeter
        label={gt`Hour`}
        unit={gt`hr`}
        period={gt`Last 60 minutes`}
        window={budget.hour}
        limitsStale={budget.limitsStale === true}
        pace={
          budget.hour.hardLimitUsd === null && budget.day.hardLimitUsd !== null
            ? budget.day.hardLimitUsd / 24
            : null
        }
        details={override}
      />
      <SpendMeter
        label={gt`Today`}
        unit={gt`day`}
        period={gt`Today`}
        window={budget.day}
        limitsStale={budget.limitsStale === true}
        details={
          <>
            <span className="text-muted-foreground">
              {gt`Resets ${{
                time: formatUpcomingTimestamp(budget.day.resetsAt, timestampFormat, now),
              }}`}
            </span>
            {override}
          </>
        }
      />
    </>
  );
}

function SpendMeter({
  label,
  unit,
  period,
  window,
  limitsStale,
  pace = null,
  details,
}: {
  readonly label: string;
  readonly unit: string;
  readonly period: string;
  readonly window: UsageBudgetWindow;
  readonly limitsStale: boolean;
  readonly pace?: number | null;
  readonly details: ReactNode;
}) {
  const gt = useGT();
  const { costUsd, softLimitUsd, hardLimitUsd, coverage } = window;
  const scale = hardLimitUsd ?? pace;
  const unavailable = coverage === "unavailable";
  const partial = coverage === "partial";
  const tone: UsageTone =
    hardLimitUsd !== null && costUsd >= hardLimitUsd
      ? "error"
      : softLimitUsd !== null && costUsd >= softLimitUsd
        ? "warning"
        : null;
  const cost = formatUsd(costUsd);
  const value = hardLimitUsd !== null ? `${cost}/${formatUsd(hardLimitUsd)}` : cost;
  const estimate = unavailable
    ? gt`cost estimate unavailable`
    : partial
      ? gt`${{ value }}, partial estimate`
      : value;
  return (
    <Meter
      label={label}
      unit={unavailable ? undefined : unit}
      fill={unavailable || scale === null ? null : scale > 0 ? (costUsd / scale) * 100 : 100}
      tone={unavailable ? null : tone}
      tick={
        hardLimitUsd !== null && hardLimitUsd > 0 && softLimitUsd !== null
          ? (softLimitUsd / hardLimitUsd) * 100
          : null
      }
      hideValue={!unavailable && scale !== null}
      showWarning={partial || unavailable || limitsStale}
      value={unavailable ? unit : value}
      ariaValue={limitsStale ? gt`${{ estimate }}, stale limits` : estimate}
      tooltip={
        <>
          <span className="text-foreground">
            {unavailable
              ? gt`${{ period }}: cost estimate unavailable`
              : hardLimitUsd !== null
                ? gt`${{ period }}: $${{ cost: costUsd.toFixed(2) }} of $${{ limit: hardLimitUsd.toFixed(2) }}`
                : gt`${{ period }}: $${{ cost: costUsd.toFixed(2) }}`}
          </span>
          <span className="text-muted-foreground">
            {gt`Estimated API cost for providers enabled in Usage on this server, not your actual bill.`}
          </span>
          {!unavailable && pace !== null ? (
            <span>{gt`Hourly pace: $${{ pace: pace.toFixed(2) }} (daily budget divided by 24, not a limit).`}</span>
          ) : null}
          {limitsStale ? (
            <span className="text-warning-foreground">{gt`Limit refresh timed out. Showing the last known limits.`}</span>
          ) : null}
          {coverage !== undefined ? (
            <span className="text-warning-foreground">
              {partial
                ? gt`Some usage is missing or unpriced. See Usage for details.`
                : gt`See Usage for details.`}
            </span>
          ) : null}
          {unavailable && hardLimitUsd !== null ? (
            <span className="text-muted-foreground">
              {gt`Hard limit: $${{ limit: hardLimitUsd.toFixed(2) }}`}
            </span>
          ) : null}
          {softLimitUsd !== null ? (
            <span className="text-muted-foreground">
              {gt`Warns at $${{ limit: softLimitUsd.toFixed(2) }}`}
            </span>
          ) : null}
          {details}
        </>
      }
    />
  );
}

function formatUsd(value: number): string {
  return `$${value.toFixed(value < 10 ? 2 : 0)}`;
}

/** A short bar, a value, and its unit, or a bar and unit; hovering or focusing it opens the details tooltip. */
function Meter({
  label,
  unit,
  fill,
  tone,
  tick = null,
  hideValue = false,
  showWarning = false,
  value,
  ariaValue = value,
  tooltip,
}: {
  readonly label: string;
  readonly unit?: string | undefined;
  readonly fill: number | null;
  readonly tone: UsageTone;
  readonly tick?: number | null;
  readonly hideValue?: boolean;
  readonly showWarning?: boolean;
  readonly value: string;
  readonly ariaValue?: string;
  readonly tooltip: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            tabIndex={0}
            role={showWarning ? "group" : undefined}
            aria-label={`${label}: ${ariaValue}`}
            className="flex h-6 cursor-default items-center gap-1 rounded-md px-1 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]"
          />
        }
      >
        {fill !== null ? (
          <UsageBar fill={fill} tone={tone} tick={tick} muted className="w-5" />
        ) : null}
        {showWarning ? (
          <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
        ) : null}
        {hideValue ? null : (
          <span className={cn("tabular-nums", usageValueTone(tone, "text-muted-foreground"))}>
            {value}
          </span>
        )}
        {unit !== undefined ? <span className="text-muted-foreground/60">{unit}</span> : null}
      </TooltipTrigger>
      <TooltipPopup side="top" sideOffset={8}>
        <div className="flex flex-col gap-0.5">{tooltip}</div>
      </TooltipPopup>
    </Tooltip>
  );
}
