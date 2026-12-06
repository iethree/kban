import { app, dialog, Menu, nativeImage, Notification, Tray, type BrowserWindow } from "electron";
import type { AgentRuntime } from "./agents/runtime";
import type { SessionStore } from "./agents/store";
import { attentionItems, type AttentionItem } from "./attention";

export interface PresenceDeps {
  runtime: AgentRuntime;
  sessions: SessionStore;
  /** The main window, if it's open. */
  window: () => BrowserWindow | null;
  /** Opens (or brings forward) the main window. */
  showWindow: () => BrowserWindow;
  /** Shows the session in the main window. */
  focusSession: (item: { projectId: string; sessionId: string }) => void;
  projectTitle: (projectId: string) => string | null;
}

/**
 * The app while agents work: a menu bar icon (agents keep running with the window closed), the dock
 * badge counting what needs the user, notifications when something does, and a check before quitting
 * with agents working.
 */
export class Presence {
  private tray: Tray | null = null;
  private quitConfirmed = false;
  private refreshQueued = false;

  constructor(private readonly deps: PresenceDeps) {
    deps.runtime.on((event) => {
      if (event.type === "approval") {
        const s = deps.sessions.get(event.approval.sessionId);
        if (s) this.notify(s.projectId, s.id, `${s.title} needs approval`, `Wants to use ${event.approval.toolName}: ${event.approval.summary}`);
      } else if (event.type === "state") {
        const s = event.session;
        if (s.state === "needs-you") this.notify(s.projectId, s.id, `${s.title} needs you`, "It asked a question or is waiting for you.");
        if (s.state === "failed") this.notify(s.projectId, s.id, `${s.title} stopped`, s.error ?? "It stopped on an error.");
      }
      this.refresh();
    });
  }

  start() {
    this.tray = new Tray(trayIcon());
    this.tray.setToolTip("kban");
    this.refresh();
  }

  /** Before quitting: true to go ahead. With agents working, asks first (they resume next launch). */
  confirmQuit(): boolean {
    if (this.quitConfirmed) return true;
    const working = this.deps.runtime.liveSessions().filter((s) => s.state === "running").length;
    if (!working) return true;
    const choice = dialog.showMessageBoxSync({
      type: "question",
      buttons: ["Quit", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      message: `${working === 1 ? "An agent is" : `${working} agents are`} working.`,
      detail: "Quit anyway? They carry on from where they stopped next time you open kban.",
    });
    this.quitConfirmed = choice === 0;
    return this.quitConfirmed;
  }

  /** Updates the dock badge and the menu bar menu, at most once per tick. */
  refresh() {
    if (this.refreshQueued) return;
    this.refreshQueued = true;
    queueMicrotask(() => {
      this.refreshQueued = false;
      this.render();
    });
  }

  private items(): AttentionItem[] {
    const { runtime, sessions } = this.deps;
    return attentionItems(
      [...runtime.liveSessions(), ...sessions.list({ states: ["needs-you"] }).filter((s) => !runtime.isLive(s.id))],
      runtime.pendingApprovals(),
    );
  }

  private render() {
    const items = this.items();
    const working = this.deps.runtime.liveSessions().filter((s) => s.state === "running");
    app.dock?.setBadge(items.length ? String(items.length) : "");
    if (!this.tray) return;
    this.tray.setTitle(working.length ? String(working.length) : "", { fontType: "monospacedDigit" });
    this.tray.setToolTip(
      [working.length ? `${working.length} working` : "No agents working", items.length ? `${items.length} need you` : ""].filter(Boolean).join(" · "),
    );
    const label = (projectId: string, title: string) => {
      const project = this.deps.projectTitle(projectId);
      return project ? `${project}: ${title}` : title;
    };
    this.tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Open kban", click: () => this.deps.showWindow() },
        { type: "separator" },
        ...(items.length
          ? [
              { label: "Needs you", enabled: false },
              ...items.slice(0, 10).map((i) => ({ label: `${label(i.projectId, i.title)} — ${i.reason}`.slice(0, 90), click: () => this.open(i) })),
              { type: "separator" as const },
            ]
          : []),
        ...(working.length
          ? [
              { label: "Working", enabled: false },
              ...working.slice(0, 10).map((s) => ({ label: label(s.projectId, s.title).slice(0, 90), click: () => this.open({ projectId: s.projectId, sessionId: s.id }) })),
              { type: "separator" as const },
            ]
          : []),
        { label: "Quit kban", role: "quit" as const },
      ]),
    );
  }

  private open(item: { projectId: string; sessionId: string }) {
    this.deps.showWindow();
    this.deps.focusSession(item);
  }

  private notify(projectId: string, sessionId: string, title: string, body: string) {
    // Not while the user is looking at the app: the chat shows it already.
    if (this.deps.window()?.isFocused() || !Notification.isSupported()) return;
    const project = this.deps.projectTitle(projectId);
    const n = new Notification({ title, subtitle: project ?? undefined, body: body.slice(0, 200), silent: false });
    n.on("click", () => this.open({ projectId, sessionId }));
    n.show();
  }
}

/** A small kanban glyph (three columns of cards) as a template image, so macOS tints it for the menu bar. */
function trayIcon() {
  const scale = 2;
  const size = 16 * scale;
  const pixels = Buffer.alloc(size * size * 4);
  const fill = (x0: number, y0: number, w: number, h: number) => {
    for (let y = y0 * scale; y < (y0 + h) * scale; y++) {
      for (let x = x0 * scale; x < (x0 + w) * scale; x++) {
        const i = (y * size + x) * 4;
        pixels[i + 3] = 255; // BGRA: black, opaque
      }
    }
  };
  // Columns of 2, 3 and 1 cards.
  fill(1, 2, 4, 3);
  fill(1, 6, 4, 3);
  fill(6, 2, 4, 3);
  fill(6, 6, 4, 3);
  fill(6, 10, 4, 3);
  fill(11, 2, 4, 3);
  const image = nativeImage.createFromBitmap(pixels, { width: size, height: size, scaleFactor: scale });
  image.setTemplateImage(true);
  return image;
}
