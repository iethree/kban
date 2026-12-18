import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Plus, RotateCcw, SquareTerminal, X } from "lucide-react";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { rovingItem, useRovingFocus } from "@kban/board-ui/lib/useRovingFocus";
import type { DesktopProject } from "../../ipc/contract";
import type { TerminalAttach, TerminalSize } from "../../ipc/terminal";
import { kban } from "../bridge";
import { openWebLink } from "./links";
import { addTab, closeTab, NO_TABS, OutputRouter, replaceShell, selectTab, shellExited, tabsFromList, type TabsState } from "./tabs";

/** The app's colours, so the terminal follows light and dark mode like the rest of the window. */
function themeOf(el: HTMLElement): ITheme {
  const style = getComputedStyle(el);
  const v = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  const accent = v("--accent", "#386de6");
  return {
    background: v("--bg", dark ? "#111111" : "#f7f7f5"),
    foreground: v("--text", dark ? "#ededea" : "#1b1b19"),
    cursor: v("--text", dark ? "#ededea" : "#1b1b19"),
    cursorAccent: v("--bg", dark ? "#111111" : "#f7f7f5"),
    selectionBackground: /^#[0-9a-f]{6}$/i.test(accent) ? `${accent}55` : accent,
  };
}

/** The shell each project showed last, so its pane opens on the same tab again. */
const lastShown = new Map<string, string>();

const tabLabel = (shell: TerminalAttach) => `Shell ${shell.number}`;

/**
 * Shells in the project's repository, one per tab. They keep running while the pane is closed or
 * moved, until their tab closes, they exit, the project is removed or the app quits.
 */
export function TerminalPanel({ project }: { project: DesktopProject }) {
  const tabs = useRovingFocus("horizontal", { initial: '[aria-selected="true"]' });
  const [state, setState] = useState<TabsState>(NO_TABS);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRef(new OutputRouter()).current;
  /** Exit codes of shells that ended, in case one ends before its tab is added. */
  const exits = useRef(new Map<string, number>()).current;
  /** The size of the tabs' terminals, for the next shell. */
  const size = useRef<TerminalSize>({ cols: 80, rows: 24 });
  const live = useRef(true);

  const withExit = (shell: TerminalAttach): TerminalAttach => (exits.has(shell.id) ? { ...shell, exitCode: exits.get(shell.id)! } : shell);

  const newTab = async () => {
    const result = await kban.invoke("terminal:create", project.id, size.current);
    if (!live.current) return;
    if (!result.ok) return setError(result.error);
    setError(null);
    setState((s) => addTab(s, withExit(result.terminal)));
  };

  const restart = async (key: string, id: string) => {
    const result = await kban.invoke("terminal:restart", id, size.current);
    if (!live.current) return;
    if (!result.ok) return setError(result.error);
    setError(null);
    router.forget(id);
    setState((s) => replaceShell(s, key, withExit(result.terminal)));
  };

  const close = (key: string, id: string) => {
    setState((s) => closeTab(s, key));
    router.forget(id);
    void kban.invoke("terminal:close", id);
  };

  useEffect(() => {
    live.current = true;
    const offData = kban.on("terminal:data", (event) => router.push(event));
    const offExit = kban.on("terminal:exit", (event) => {
      exits.set(event.id, event.exitCode);
      setState((s) => shellExited(s, event.id, event.exitCode));
    });
    // Per run of this effect, so that only the last run's list is used when it runs twice.
    let current = true;
    void kban.invoke("terminal:list", project.id).then(async (shells) => {
      if (!current) return;
      if (shells.length) setState(tabsFromList(shells, lastShown.get(project.id) ?? null));
      // The first time the pane opens, it opens with a shell.
      else await newTab();
      setLoaded(true);
    });
    return () => {
      current = false;
      live.current = false;
      offData();
      offExit();
    };
    // The panel is keyed by project.
  }, []);

  const activeTab = state.tabs.find((t) => t.key === state.active);
  useEffect(() => {
    if (activeTab) lastShown.set(project.id, activeTab.shell.id);
  }, [activeTab?.shell.id]);

  const onTabAuxClick = (key: string, id: string) => (event: MouseEvent) => {
    // Middle-click closes a tab, as in a browser.
    if (event.button === 1) close(key, id);
  };

  return (
    <aside className="terminal-pane" aria-label="Terminal">
      <header className="chat-header terminal-header">
        <div {...tabs} className="terminal-tabs" role="tablist" aria-label="Terminals">
          {state.tabs.map(({ key, shell }) => {
            const active = key === state.active;
            const label = tabLabel(shell);
            return (
              <div
                key={key}
                className={`terminal-tab${active ? " is-active" : ""}${shell.exitCode !== null ? " is-exited" : ""}`}
                onAuxClick={onTabAuxClick(key, shell.id)}
              >
                <button
                  type="button"
                  {...rovingItem}
                  role="tab"
                  id={`terminal-tab-${key}`}
                  aria-selected={active}
                  aria-controls={`terminal-panel-${key}`}
                  className="terminal-tab-label"
                  title={shell.exitCode !== null ? `${label} (exited)` : label}
                  onClick={() => {
                    if (active) document.getElementById(`terminal-panel-${key}`)?.querySelector("textarea")?.focus();
                    else setState((s) => selectTab(s, key));
                  }}
                >
                  <SquareTerminal size={12} aria-hidden />
                  {label}
                </button>
                <button type="button" className="terminal-tab-close" onClick={() => close(key, shell.id)} aria-label={`Close ${label}`} title={`Close ${label}`}>
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>
        <button type="button" className="btn btn-ghost btn-sm terminal-new" onClick={() => void newTab()} aria-label="New terminal" title="New terminal">
          <Plus size={14} />
        </button>
      </header>
      {error && <p className="form-error chat-error">{error}</p>}
      <div className="terminal-tab-panels">
        {state.tabs.map(({ key, shell }) => (
          <TerminalTab
            key={key}
            tabKey={key}
            shell={shell}
            active={key === state.active}
            router={router}
            onSize={(s) => (size.current = s)}
            onRestart={() => void restart(key, shell.id)}
          />
        ))}
        {loaded && !state.tabs.length && (
          <div className="terminal-empty">
            <p>No terminals open.</p>
            <button type="button" className="btn btn-sm" onClick={() => void newTab()}>
              <Plus size={14} />
              New terminal
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}

/**
 * One tab's terminal. It stays mounted while other tabs are shown, hidden rather than removed, so its
 * scrollback and state are kept; when its shell starts again it's cleared for the new one.
 */
function TerminalTab({
  tabKey,
  shell,
  active,
  router,
  onSize,
  onRestart,
}: {
  tabKey: string;
  shell: TerminalAttach;
  active: boolean;
  router: OutputRouter;
  onSize: (size: TerminalSize) => void;
  onRestart: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  /** The shell this terminal shows now: input and resizes go to it. */
  const shown = useRef<string | null>(null);
  const callbacks = useRef({ onSize });
  callbacks.current = { onSize };

  useEffect(() => {
    const el = host.current!;
    const t = new Terminal({
      fontFamily: '"SF Mono", Menlo, Monaco, monospace',
      fontSize: 12,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 5000,
      allowProposedApi: false,
      macOptionIsMeta: true,
      theme: themeOf(el),
      // OSC 8 hyperlinks (e.g. from `ls --hyperlink`, gh): web pages open in the browser, nothing else opens.
      linkHandler: { activate: (_event, uri) => void openWebLink(uri) },
    });
    const f = new FitAddon();
    t.loadAddon(f);
    // URLs printed as plain text: clicking one opens it in the browser.
    t.loadAddon(new WebLinksAddon((_event, uri) => void openWebLink(uri)));
    t.open(el);
    term.current = t;
    const fit = () => {
      // A pane that's collapsed to nothing has no size to fit to.
      if (!el.clientWidth || !el.clientHeight) return;
      try {
        f.fit();
      } catch {}
    };
    fit();

    const input = t.onData((data) => {
      if (shown.current) void kban.invoke("terminal:write", shown.current, data);
    });
    const resized = t.onResize(({ cols, rows }) => {
      callbacks.current.onSize({ cols, rows });
      if (shown.current) void kban.invoke("terminal:resize", shown.current, { cols, rows });
    });
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    const scheme = matchMedia("(prefers-color-scheme: dark)");
    const retheme = () => (t.options.theme = themeOf(el));
    scheme.addEventListener("change", retheme);

    return () => {
      input.dispose();
      resized.dispose();
      observer.disconnect();
      scheme.removeEventListener("change", retheme);
      t.dispose();
      term.current = null;
    };
  }, []);

  // Shows the shell: its backlog, then whatever comes after it. A shell started again in this tab replaces the last one's output.
  useEffect(() => {
    const t = term.current!;
    if (shown.current !== null) t.reset();
    shown.current = shell.id;
    t.write(shell.backlog);
    const detach = router.attach(shell.id, shell.seq, (data) => t.write(data));
    // The shell may have been started, or last shown, at another size.
    callbacks.current.onSize({ cols: t.cols, rows: t.rows });
    void kban.invoke("terminal:resize", shell.id, { cols: t.cols, rows: t.rows });
    return detach;
  }, [shell.id]);

  useEffect(() => {
    if (active) term.current?.focus();
  }, [active, shell.id]);

  return (
    <div
      className={`terminal-tab-panel${active ? " is-active" : ""}`}
      role="tabpanel"
      id={`terminal-panel-${tabKey}`}
      aria-labelledby={`terminal-tab-${tabKey}`}
    >
      {shell.exitCode !== null && (
        <div className="terminal-exited" role="status">
          The shell exited{shell.exitCode ? ` with code ${shell.exitCode}` : ""}.
          <button type="button" className="btn btn-sm" onClick={onRestart}>
            <RotateCcw size={14} />
            Start a new shell
          </button>
        </div>
      )}
      <div className="terminal-host" ref={host} onClick={() => term.current?.focus()} />
    </div>
  );
}
