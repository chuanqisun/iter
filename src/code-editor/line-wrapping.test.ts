import { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { isLineWrappingEnabled, lineWrapping, lineWrappingKeyBinding, toggleLineWrapping } from "./line-wrapping";

function createFakeView(defaultWrapped?: boolean) {
  const view = {
    state: EditorState.create({
      doc: "a very long line",
      extensions: [lineWrapping(defaultWrapped)],
    }),
    dispatch(spec: Parameters<EditorState["update"]>[0]) {
      view.state = view.state.update(spec).state;
    },
  };
  return view as unknown as EditorView;
}

function createKeyEvent(overrides: Partial<KeyboardEvent> = {}) {
  return {
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    code: "KeyZ",
    key: "Ω",
    ...overrides,
  } as KeyboardEvent;
}

describe("lineWrapping extension", () => {
  it("enables line wrapping by default", () => {
    const view = createFakeView();
    expect(isLineWrappingEnabled(view.state)).toBe(true);
  });

  it("can start with line wrapping disabled", () => {
    const view = createFakeView(false);
    expect(isLineWrappingEnabled(view.state)).toBe(false);
  });

  it("toggles line wrapping off and back on", () => {
    const view = createFakeView();

    expect(toggleLineWrapping(view)).toBe(true);
    expect(isLineWrappingEnabled(view.state)).toBe(false);

    expect(toggleLineWrapping(view)).toBe(true);
    expect(isLineWrappingEnabled(view.state)).toBe(true);
  });

  it("binds Alt-z to toggle line wrapping", () => {
    const view = createFakeView();

    expect(lineWrappingKeyBinding.key).toBe("Alt-z");
    expect(lineWrappingKeyBinding.run?.(view)).toBe(true);
    expect(isLineWrappingEnabled(view.state)).toBe(false);
  });

  it("toggles via macOS Option+Z fallback when event.code is KeyZ", () => {
    const view = createFakeView();

    expect(lineWrappingKeyBinding.any?.(view, createKeyEvent())).toBe(true);
    expect(isLineWrappingEnabled(view.state)).toBe(false);
  });

  it.each([
    { altKey: false },
    { ctrlKey: true },
    { metaKey: true },
    { shiftKey: true },
    { code: "KeyX" },
  ])("ignores unrelated key events in any handler", (overrides) => {
    const view = createFakeView();

    expect(lineWrappingKeyBinding.any?.(view, createKeyEvent(overrides))).toBe(false);
    expect(isLineWrappingEnabled(view.state)).toBe(true);
  });
});
