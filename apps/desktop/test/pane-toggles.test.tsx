import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { PaneToggles } from "../src/renderer/PaneToggles";

test("pane tooltips and accessible names show the current action and View menu shortcut", () => {
  const panes = { board: true, chat: true, terminal: false, code: false, github: false, commands: false };
  const render = () => renderToStaticMarkup(<PaneToggles panes={panes} showPane={() => {}} />);
  const html = render();
  const actions = ["Hide the board", "Hide agents", "Show the terminal", "Show the code", "Show GitHub pull requests", "Show commands"];
  actions.forEach((action, index) => {
    const label = `${action} (⌃⌘${index + 1})`;
    expect(html).toContain(`data-tooltip="${label}"`);
    expect(html).toContain(`aria-label="${label}"`);
  });

  panes.terminal = true;
  expect(render()).toContain('data-tooltip="Hide the terminal (⌃⌘3)"');
});
