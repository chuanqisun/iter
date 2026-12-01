import { Compartment, type Extension } from "@codemirror/state";
import { EditorView, keymap, type KeyBinding } from "@codemirror/view";

const lineWrappingCompartment = new Compartment();

export function isLineWrappingEnabled(state: EditorView["state"]): boolean {
  return lineWrappingCompartment.get(state) === EditorView.lineWrapping;
}

export function toggleLineWrapping(view: EditorView): boolean {
  const isWrapping = isLineWrappingEnabled(view.state);
  view.dispatch({
    effects: lineWrappingCompartment.reconfigure(isWrapping ? [] : EditorView.lineWrapping),
  });
  return true;
}

export const lineWrappingKeyBinding: KeyBinding = {
  key: "Alt-z",
  any: (view, event) =>
    event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.code === "KeyZ"
      ? toggleLineWrapping(view)
      : false,
  run: toggleLineWrapping,
};

export function lineWrapping(defaultWrapped = true): Extension {
  return [
    lineWrappingCompartment.of(defaultWrapped ? EditorView.lineWrapping : []),
    keymap.of([lineWrappingKeyBinding]),
  ];
}
