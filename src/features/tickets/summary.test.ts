import { describe, expect, it } from "vitest";
import { closedRows, stepSummary, testsLeft, testsLine, testsPhrase, type StepRecord, type SummaryInput } from "./summary";

const step = (stage: StepRecord["stage"], over: Partial<StepRecord> = {}): StepRecord => ({ stage, answer: null, notes: null, done_at: "2026-11-20T18:00:00Z", done_by_name: "Rane", skipped: false, updated_at: "2026-11-20T18:00:00Z", ...over });
const pass3 = [{ kind: "time", result: "pass" }, { kind: "water", result: "pass" }, { kind: "looks", result: "pass" }];
const waterFail = [{ kind: "time", result: "pass" }, { kind: "water", result: "fail" }, { kind: "looks", result: "pass" }];

function input(over: Partial<SummaryInput> = {}): SummaryInput {
  return {
    stage: "closed",
    needs_payment: false,
    payment_amount: null,
    closed_at: "2026-11-22T18:00:00Z",
    ship_carrier: "USPS",
    ship_tracking: "9400",
    steps: [step("check_in"), step("inspect", { answer: true }), step("supply", { answer: true }), step("repair", { answer: true, notes: "Crown tube replaced." }), step("payment", { skipped: true }), step("ship")],
    tests: pass3,
    test_notes: "+2 s/d dial up.",
    messages: [],
    ...over,
  };
}

describe("checks on Repair & test", () => {
  it("lists the checks with no result yet", () => {
    expect(testsLeft([])).toEqual(["time", "water", "looks"]);
    expect(testsLeft([{ kind: "water" }])).toEqual(["time", "looks"]);
    expect(testsLeft(pass3)).toEqual([]);
  });

  it("words the rail's short phrase", () => {
    expect(testsPhrase(pass3)).toBe("all pass");
    expect(testsPhrase(waterFail)).toBe("water resistance failed");
    expect(testsPhrase([{ kind: "time", result: "pass" }])).toBeNull();
  });

  it("words the closed record's line", () => {
    expect(testsLine(pass3)).toBe("Timekeeping, water resistance, condition · all pass");
    expect(testsLine(waterFail)).toBe("Water resistance failed · timekeeping, condition pass");
    expect(testsLine([])).toBeNull();
  });
});

describe("the combined step in summaries", () => {
  it("folds the repair and its checks into one rail line", () => {
    expect(stepSummary(input(), "repair")).toBe("Crown tube replaced. · all pass");
    expect(stepSummary(input({ tests: waterFail }), "repair")).toBe("Crown tube replaced. · water resistance failed");
  });

  it("keeps Repaired and Tested as two lines of the closed record", () => {
    const rows = closedRows({ ...input({ tests: waterFail, test_notes: "Holds to 50 m only; customer told." }), issue: "Crown loose", source: "by_hand", coverage: "warranty", check_in_by: "Rane" }, new Date("2026-11-30T18:00:00Z"));
    expect(rows.find((r) => r.label === "Repaired")?.text).toBe("Crown tube replaced. · Nov 20");
    expect(rows.find((r) => r.label === "Tested")?.text).toBe("Water resistance failed · timekeeping, condition pass · Holds to 50 m only; customer told.");
  });

  it("says skipped when nothing was wrong", () => {
    const steps = input().steps.map((s) => (s.stage === "repair" || s.stage === "supply" ? { ...s, skipped: true } : s));
    const rows = closedRows({ ...input({ steps, tests: [], test_notes: null }), issue: null, source: "by_hand", coverage: "warranty", check_in_by: null });
    expect(rows.find((r) => r.label === "Tested")?.text).toBe("Skipped · nothing wrong");
  });
});
