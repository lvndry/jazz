import { describe, expect, it } from "bun:test";
import {
  createPickerState,
  derivePickerView,
  filterAndRank,
  reducePicker,
  resolvePicker,
  typedAnswer,
  type PickerChoice,
} from "./picker-core";

const CHOICES: readonly PickerChoice[] = [
  { label: "Alpha", value: "a", description: "first" },
  { label: "Beta", value: "b", description: "second", disabled: true },
  { label: "Gamma", value: "g", description: "third" },
  { label: "Delta", value: "d" },
];

describe("filterAndRank", () => {
  it("returns every choice when the query is empty, preserving order", () => {
    const ranked = filterAndRank(CHOICES, "");
    expect(ranked.map((candidate) => candidate.originalIndex)).toEqual([0, 1, 2, 3]);
  });

  it("ranks matches by label position, not just membership", () => {
    const ranked = filterAndRank(
      [
        { label: "Zeta model", value: "z" },
        { label: "Alpha model", value: "a" },
      ],
      "model",
    );
    // Both match at a word boundary; the tie-break is the lower match index,
    // so "Zeta model" (index 5) sorts before "Alpha model" (index 6).
    expect(ranked[0]?.originalIndex).toBe(0);
    expect(ranked[1]?.originalIndex).toBe(1);
  });

  it("reports the match offset inside the label", () => {
    const ranked = filterAndRank([{ label: "Alpha model", value: "a" }], "model");
    expect(ranked[0]?.matchIndex).toBe(6);
  });
});

describe("derivePickerView", () => {
  it("marks the cursor row active and carries the description", () => {
    const state = createPickerState({ type: "select", choices: CHOICES, initialCursor: 2 });
    const view = derivePickerView(state);
    expect(view.rows[2]?.active).toBe(true);
    expect(view.rows[0]?.active).toBe(false);
    expect(view.rows[2]?.description).toBe("third");
    expect(view.filteredCount).toBe(4);
  });

  it("reflects the checked set for multi-select", () => {
    const state = createPickerState({
      type: "checkbox",
      choices: CHOICES,
      allowMultiple: true,
      defaultChecked: [0, 2],
    });
    const view = derivePickerView(state);
    expect(view.rows[0]?.selected).toBe(true);
    expect(view.rows[1]?.selected).toBe(false);
    expect(view.rows[2]?.selected).toBe(true);
  });

  it("carries a choice's preview through to its row, and leaves it off choices without one", () => {
    const withPreview: readonly PickerChoice[] = [
      { label: "Full", value: "full", preview: [[{ text: "swatch" }]] },
      { label: "None", value: "none" },
    ];
    const state = createPickerState({ type: "select", choices: withPreview, initialCursor: 0 });
    const view = derivePickerView(state);
    expect(view.rows[0]?.preview).toEqual([[{ text: "swatch" }]]);
    expect(view.rows[1]?.preview).toBeUndefined();
  });
});

describe("reducePicker", () => {
  it("resets the cursor when the query changes", () => {
    const state = createPickerState({ type: "search", choices: CHOICES, initialCursor: 3 });
    const next = reducePicker(state, { kind: "setQuery", query: "a" });
    expect(next.query).toBe("a");
    expect(next.cursor).toBe(0);
  });

  it("skips disabled rows when moving", () => {
    const state = createPickerState({ type: "select", choices: CHOICES, initialCursor: 0 });
    // From Alpha (0) moving down should land on Gamma (2), skipping Beta (1, disabled).
    const next = reducePicker(state, { kind: "move", delta: 1 });
    expect(next.cursor).toBe(2);
  });

  it("toggles the checked set on toggle for multi-select", () => {
    const state = createPickerState({
      type: "checkbox",
      choices: CHOICES,
      allowMultiple: true,
      initialCursor: 2,
    });
    const toggled = reducePicker(state, { kind: "toggle" });
    expect(toggled.checked.has(2)).toBe(true);
    const untoggled = reducePicker(toggled, { kind: "toggle" });
    expect(untoggled.checked.has(2)).toBe(false);
  });

  it("toggleAll checks every enabled row, then clears them when all are checked", () => {
    const state = createPickerState({ type: "checkbox", choices: CHOICES, allowMultiple: true });
    const allChecked = reducePicker(state, { kind: "toggleAll" });
    expect([...allChecked.checked].sort()).toEqual([0, 2, 3]);
    const cleared = reducePicker(allChecked, { kind: "toggleAll" });
    expect([...cleared.checked]).toEqual([]);
  });

  it("toggleAll only touches rows the filter shows", () => {
    const state = createPickerState({
      type: "checkbox",
      choices: CHOICES,
      allowMultiple: true,
      defaultChecked: [3],
    });
    const filtered = reducePicker(state, { kind: "setQuery", query: "gamma" });
    const toggled = reducePicker(filtered, { kind: "toggleAll" });
    expect([...toggled.checked].sort()).toEqual([2, 3]);
  });

  it("ignores toggleAll outside multi-select", () => {
    const state = createPickerState({ type: "select", choices: CHOICES });
    expect(reducePicker(state, { kind: "toggleAll" })).toBe(state);
  });

  it("ignores toggle outside multi-select", () => {
    const state = createPickerState({ type: "select", choices: CHOICES, initialCursor: 0 });
    expect(reducePicker(state, { kind: "toggle" })).toBe(state);
  });

  it("jumps to a valid quick-pick index and ignores disabled/out-of-range", () => {
    const state = createPickerState({ type: "select", choices: CHOICES });
    expect(reducePicker(state, { kind: "quickPick", index: 2 }).cursor).toBe(2);
    expect(reducePicker(state, { kind: "quickPick", index: 99 }).cursor).toBe(0);
  });
});

describe("resolvePicker", () => {
  it("resolves the active single choice", () => {
    const state = createPickerState({ type: "select", choices: CHOICES, initialCursor: 2 });
    expect(resolvePicker(state)).toEqual({ kind: "single", value: "g" });
  });

  it("resolves all checked values for multi-select, in original order", () => {
    const state = createPickerState({
      type: "checkbox",
      choices: CHOICES,
      allowMultiple: true,
      defaultChecked: [2, 0],
    });
    expect(resolvePicker(state)).toEqual({ kind: "multi", values: ["a", "g"] });
  });

  it("falls back to the custom value when allowed and nothing is active", () => {
    const state = createPickerState({
      type: "questionnaire",
      choices: CHOICES,
      allowCustom: true,
      customValue: "typed",
      // A query that matches nothing leaves no active row to resolve.
      query: "zzz-no-match",
    });
    expect(resolvePicker(state)).toEqual({ kind: "custom", value: "typed" });
  });

  it("resolves none when there is nothing to select", () => {
    const state = createPickerState({ type: "select", choices: CHOICES, initialCursor: 1 });
    // Cursor on a disabled row with no custom fallback.
    expect(resolvePicker(state).kind).toBe("none");
  });
});

describe("typed answer", () => {
  const typing = (query: string) =>
    reducePicker(createPickerState({ type: "select", choices: CHOICES, allowCustom: true }), {
      kind: "setQuery",
      query,
    });

  it("offers nothing when the picker does not accept typed answers", () => {
    const state = reducePicker(createPickerState({ type: "select", choices: CHOICES }), {
      kind: "setQuery",
      query: "zzz",
    });
    expect(typedAnswer(state)).toBeUndefined();
    expect(derivePickerView(state).typedAnswer).toBeUndefined();
    expect(resolvePicker(state).kind).toBe("none");
  });

  it("offers nothing for whitespace-only input", () => {
    expect(typedAnswer(typing("   "))).toBeUndefined();
  });

  it("resolves the trimmed query when nothing matches", () => {
    const state = typing("  only src/  ");
    expect(derivePickerView(state).typedAnswer).toEqual({ text: "only src/", active: true });
    expect(resolvePicker(state)).toEqual({ kind: "custom", value: "only src/" });
  });

  it("keeps a match ahead of the typed row until the cursor moves past it", () => {
    const onMatch = typing("alp");
    expect(resolvePicker(onMatch)).toEqual({ kind: "single", value: "a" });
    expect(derivePickerView(onMatch).typedAnswer?.active).toBe(false);

    const onTyped = reducePicker(onMatch, { kind: "move", delta: 1 });
    expect(derivePickerView(onTyped).typedAnswer?.active).toBe(true);
    expect(resolvePicker(onTyped)).toEqual({ kind: "custom", value: "alp" });

    const last = reducePicker(onMatch, { kind: "last" });
    expect(resolvePicker(last)).toEqual({ kind: "custom", value: "alp" });
  });

  it("ignores customValue on a select: the query is the answer", () => {
    const state = createPickerState({
      type: "select",
      choices: CHOICES,
      allowCustom: true,
      customValue: "stale",
      query: "zzz",
    });
    expect(resolvePicker(state)).toEqual({ kind: "custom", value: "zzz" });
  });
});
