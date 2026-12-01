"use client";

import { CheckCircle, Circle, XCircle } from "@phosphor-icons/react";
import { TEST_KINDS, TEST_LABELS, type TestKind, type TestResult } from "@/features/pipeline";
import { cn } from "@/lib/utils";

/**
 * The three checks on Repair & test: one row per check with its description
 * and a Pass | Fail pair on the right. A passed row gets the gold border and
 * panel fill, a failed one the coral border. Clicking the lit half again
 * clears the result. What failed is written in the test notes below.
 */
export const TEST_DESCRIPTIONS: Record<TestKind, string> = {
  time: "Rate and amplitude within spec on the timegrapher.",
  water: "Pressure test passed to the model's rating.",
  looks: "Dial, hands, crystal and case clean; no marks from the work.",
};

export type TestResults = Partial<Record<TestKind, TestResult>>;

export function TestRows({ results, onPick, disabled }: { results: TestResults; onPick: (kind: TestKind, result: TestResult | null) => void; disabled: boolean }) {
  return (
    <div className="flex flex-col gap-2.5">
      {TEST_KINDS.map((kind) => {
        const ok = results[kind] === "pass";
        const fail = results[kind] === "fail";
        return (
          <div key={kind} className={cn("grid grid-cols-[1fr_auto] items-center gap-4 rounded-xs border px-[18px] py-3.5", ok ? "border-gold bg-panel" : fail ? "border-coral" : "border-border-strong")}>
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="flex items-center gap-2 text-[17px] font-medium text-ink">
                {ok ? <CheckCircle size={18} className="shrink-0 text-green" aria-hidden /> : fail ? <XCircle size={18} className="shrink-0 text-coral" aria-hidden /> : <Circle size={18} className="shrink-0 text-ink-3" aria-hidden />}
                {TEST_LABELS[kind]}
              </span>
              <span className="text-[13px] text-ink-3">{TEST_DESCRIPTIONS[kind]}</span>
            </div>
            <span role="group" aria-label={`${TEST_LABELS[kind]} result`} className="inline-flex rounded-xs border border-border-strong text-[13px]">
              <button
                type="button"
                aria-pressed={ok}
                disabled={disabled}
                onClick={() => onPick(kind, ok ? null : "pass")}
                className={cn("px-3.5 py-[7px] transition-colors disabled:cursor-default", ok ? "bg-panel text-green" : "text-ink-2 hover:text-ink")}
              >
                Pass
              </button>
              <button
                type="button"
                aria-pressed={fail}
                disabled={disabled}
                onClick={() => onPick(kind, fail ? null : "fail")}
                className={cn("border-l border-border-strong px-3.5 py-[7px] transition-colors disabled:cursor-default", fail ? "bg-coral/10 text-coral" : "text-ink-2 hover:text-ink")}
              >
                Fail
              </button>
            </span>
          </div>
        );
      })}
    </div>
  );
}
