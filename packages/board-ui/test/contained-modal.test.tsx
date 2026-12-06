import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let Modal: typeof import("../src/ui").Modal;

beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ Modal } = await import("../src/ui"));
});
afterAll(() => GlobalRegistrator.unregister());

function mount(dismissible = true) {
  let closes = 0;
  const pane = document.createElement("div");
  const outside = document.createElement("button");
  document.body.append(pane, outside);
  const root = createRoot(pane);
  act(() =>
    root.render(
      <Modal open contained dismissible={dismissible} onClose={() => closes++}>
        <input aria-label="inside" />
      </Modal>,
    ),
  );
  const host = pane.querySelector<HTMLElement>(".modal-host")!;
  const dialog = host.querySelector("dialog")!;
  const input = dialog.querySelector("input")!;
  const escape = (target: Element, claim = false) =>
    act(() => {
      const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      if (claim) target.addEventListener("keydown", (ev) => ev.preventDefault(), { once: true });
      target.dispatchEvent(e);
    });
  const cleanup = () => {
    act(() => root.unmount());
    pane.remove();
    outside.remove();
  };
  return { host, dialog, input, outside, escape, closes: () => closes, cleanup };
}

test("a contained modal opens without showModal, inside its host", () => {
  const m = mount();
  expect(m.host.parentElement).not.toBeNull();
  expect(m.dialog.open).toBe(true);
  expect(m.host.hidden).toBe(false);
  m.cleanup();
});

test("Escape inside closes it; Escape elsewhere or already claimed doesn't", () => {
  const m = mount();
  m.escape(m.outside);
  expect(m.closes()).toBe(0);
  m.escape(m.input, true);
  expect(m.closes()).toBe(0);
  m.escape(m.input);
  expect(m.closes()).toBe(1);
  m.cleanup();
});

test("clicking the dimmed area closes it; clicking the dialog doesn't", () => {
  const m = mount();
  act(() => void m.dialog.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  expect(m.closes()).toBe(0);
  act(() => void m.host.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  expect(m.closes()).toBe(1);
  m.cleanup();
});

test("a contained modal that isn't dismissible ignores Escape and the dimmed area", () => {
  const m = mount(false);
  m.escape(m.input);
  act(() => void m.host.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  expect(m.closes()).toBe(0);
  m.cleanup();
});
