import { useEffect, useRef, useState } from "react";
import { RotateCcw, X } from "lucide-react";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import type { DesktopProject } from "../../ipc/contract";
import type { TerminalApi, TerminalAttach, TerminalEvents, TerminalSize } from "../../ipc/terminal";
import { kban } from "../bridge";
import { openWebLink } from "./links";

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

/** A shell in the project's repository. It keeps running while the pane is closed, until it exits or the app quits. */
export function TerminalPanel({ project, onClose }: { project: DesktopProject; onClose: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  /** The shell being shown, and the last output written from it. */
  const current = useRef<{ id: string; seq: number } | null>(null);
  /** Output that arrived while a shell was starting, before `terminal:open` answered. */
  const pending = useRef<TerminalEvents["terminal:data"][]>([]);
  const [attached, setAttached] = useState<TerminalAttach | null>(null);
  const [exited, setExited] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const size = (): TerminalSize => ({ cols: term.current?.cols ?? 80, rows: term.current?.rows ?? 24 });

  /** Shows the shell main started or found: its backlog, then whatever came after it. */
  const show = (result: ReturnType<TerminalApi["terminal:open"]>, reset: boolean) => {
    const t = term.current;
    if (!t) return;
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setError(null);
    setExited(null);
    if (reset) t.reset();
    const shown = { id: result.terminal.id, seq: result.terminal.seq };
    current.current = shown;
    t.write(result.terminal.backlog);
    for (const event of pending.current.splice(0)) {
      if (event.id === shown.id && event.seq > shown.seq) {
        shown.seq = event.seq;
        t.write(event.data);
      }
    }
    setAttached(result.terminal);
    t.focus();
  };

  const restart = async () => {
    current.current = null;
    show(await kban.invoke("terminal:restart", project.id, size()), true);
  };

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
    try {
      f.fit();
    } catch {}

    // Output from the shell. Events can arrive before `terminal:open` answers; those already in its backlog are skipped.
    const offData = kban.on("terminal:data", (event) => {
      const shown = current.current;
      if (!shown) return void pending.current.push(event);
      if (event.id !== shown.id || event.seq <= shown.seq) return;
      shown.seq = event.seq;
      t.write(event.data);
    });
    const offExit = kban.on("terminal:exit", (event) => {
      if (event.id === current.current?.id) setExited(event.exitCode);
    });
    const input = t.onData((data) => {
      const shown = current.current;
      if (shown) void kban.invoke("terminal:write", shown.id, data);
    });
    const resized = t.onResize(({ cols, rows }) => {
      const shown = current.current;
      if (shown) void kban.invoke("terminal:resize", shown.id, { cols, rows });
    });
    const observer = new ResizeObserver(() => {
      try {
        f.fit();
      } catch {}
    });
    observer.observe(el);
    const scheme = matchMedia("(prefers-color-scheme: dark)");
    const retheme = () => (t.options.theme = themeOf(el));
    scheme.addEventListener("change", retheme);

    let live = true;
    void kban.invoke("terminal:open", project.id, { cols: t.cols, rows: t.rows }).then((result) => {
      if (live) show(result, false);
    });

    return () => {
      live = false;
      offData();
      offExit();
      input.dispose();
      resized.dispose();
      observer.disconnect();
      scheme.removeEventListener("change", retheme);
      t.dispose();
      term.current = null;
      current.current = null;
      pending.current = [];
    };
    // One terminal per mount: the panel is keyed by project.
  }, []);

  return (
    <aside className="terminal-pane" aria-label="Terminal">
      <header className="chat-header terminal-header">
        <strong>Terminal</strong>
        <span className="terminal-cwd" title={attached?.cwd}>
          {attached?.cwd.split("/").filter(Boolean).pop() ?? ""}
        </span>
        <span className="chat-header-fill" />
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void restart()} title="Restart the shell">
          <RotateCcw size={14} />
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close terminal" title="Close terminal (the shell keeps running)">
          <X size={14} />
        </button>
      </header>
      {error && <p className="form-error chat-error">{error}</p>}
      {exited !== null && (
        <div className="terminal-exited" role="status">
          The shell exited{exited ? ` with code ${exited}` : ""}.
          <button type="button" className="btn btn-sm" onClick={() => void restart()}>
            <RotateCcw size={14} />
            Start a new shell
          </button>
        </div>
      )}
      <div className="terminal-host" ref={host} onClick={() => term.current?.focus()} />
    </aside>
  );
}
