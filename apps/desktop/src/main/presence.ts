import { app, dialog, Menu, nativeImage, Notification, Tray, type BrowserWindow } from "electron";
import { trayIconPng } from "./icon";
import type { AgentRuntime } from "./agents/runtime";
import type { AgentStatuses } from "./agents/status";
import { attentionItems, type AttentionItem } from "./attention";
import { statusNotice, type AgentStatus, type StatusNotice } from "../ipc/status";
import type { NotificationSettings } from "../ipc/contract";
import type { Card } from "@kban/shared/types";
import { statusSystemNotice, type SystemNotice } from "./notifications";

export interface PresenceDeps {
  runtime: AgentRuntime;
  statuses: AgentStatuses;
  /** The main window, if it's open. */
  window: () => BrowserWindow | null;
  /** Opens (or brings forward) the main window. */
  showWindow: () => BrowserWindow;
  /** Shows the session in the main window. */
  focusSession: (item: { projectId: string; sessionId: string }) => void;
  /** Shows the project in the main window, and opens the card if there is one. */
  focusCard: (item: { projectId: string; cardId: string | null }) => void;
  projectTitle: (projectId: string) => string | null;
  /** A card on the project's board, if the board is open; for naming a card's agent. */
  card: (projectId: string, cardId: string) => Pick<Card, "number" | "title"> | null;
  /** Which events the user wants notifications for. */
  notifications: () => NotificationSettings;
  /** Shows a toast in the main window, for news that comes while the user is looking at it. */
  toast: (notice: StatusNotice) => void;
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
  /** Notifications on screen: kept referenced, or a garbage-collected one loses its click handler. */
  private shown = new Set<Notification>();

  constructor(private readonly deps: PresenceDeps) {
    deps.statuses.on((next, prev) => {
      const notice = statusNotice(prev, next);
      if (notice) this.notify(notice);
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

  /** What needs the user, and the agents working, from the sessions that can be either. */
  private current(): { items: AttentionItem[]; working: AgentStatus[] } {
    const active = this.deps.statuses.list({ states: ["running", "needs-you"] });
    return { items: attentionItems(active), working: active.filter((s) => s.state === "running") };
  }

  private render() {
    const { items, working } = this.current();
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
              ...working.slice(0, 10).map((s) => ({ label: label(s.projectId, s.title).slice(0, 90), click: () => this.open({ projectId: s.projectId, sessionId: s.sessionId }) })),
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

  private notify(notice: StatusNotice) {
    // While the user is looking at the app, the chat, the dots and the dock badge show what needs
    // them; a failure gets a toast too, as it could be in another project.
    if (this.deps.window()?.isFocused()) {
      if (notice.kind === "failed") this.deps.toast(notice);
      return;
    }
    if (notice.kind === "needs-you" && !this.deps.notifications().question) return;
    const card = notice.cardId ? this.deps.card(notice.projectId, notice.cardId) : null;
    this.show(statusSystemNotice(notice, this.deps.projectTitle(notice.projectId), card));
  }

  /**
   * Shows a macOS notification, unless the user is looking at the app, where the board and the chat
   * show the same news. A click opens the session it's about, else its card, else its project.
   */
  show(notice: SystemNotice) {
    if (this.deps.window()?.isFocused()) return;
    if (!Notification.isSupported()) return;
    const n = new Notification({ title: notice.title, subtitle: notice.subtitle || undefined, body: notice.body, silent: false });
    const { projectId, sessionId, cardId } = notice;
    n.on("click", () => {
      if (sessionId) return this.open({ projectId, sessionId });
      this.deps.showWindow();
      this.deps.focusCard({ projectId, cardId });
    });
    this.shown.add(n);
    const forget = () => this.shown.delete(n);
    n.on("click", forget);
    n.on("close", forget);
    n.show();
  }
}

/** The app icon as a template image, so macOS tints it for the menu bar. */
function trayIcon() {
  const image = nativeImage.createFromBuffer(trayIconPng(), { scaleFactor: 2 });
  image.setTemplateImage(true);
  return image;
}
