import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Bot, CodeXml, Command, ExternalLink, GitPullRequest, KeyRound, SquareKanban, SquareTerminal, WifiOff } from "lucide-react";
import { CommandsPane } from "./CommandsPane";
import { CommandPalette, type PaletteProps } from "./CommandPalette";
import { CardAgent } from "./chat/CardAgent";
import { ChatPanel } from "./chat/ChatPanel";
import { TerminalPanel } from "./terminal/TerminalPanel";
import { CodePanel } from "./code/CodePanel";
import { GithubPanel } from "./github/GithubPanel";
import { DEFAULT_LAYOUT, loadLayout, loadPanes, movePane, PANES, saveLayout, setPane, type Pane, type PaneLayout as Layout, type Panes } from "./panes";
import { savedWorkspace, saveWorkspace } from "./workspace";
import { PaneToggles } from "./PaneToggles";
import { PaneLayout, type LayoutPane } from "./PaneLayout";
import { PlanUsageMeter } from "./PlanUsageMeter";
import { SupervisorControls } from "./SupervisorControls";
import { OpenInVSCode } from "./OpenInVSCode";
import { LIMITS, type Doc } from "@kban/shared/types";
import { projectPath, type ProjectRoute } from "@kban/shared/urls";
import { ActivityView } from "@kban/board-ui/ActivityView";
import { BoardSkeleton, BoardView } from "@kban/board-ui/BoardView";
import { CardModal } from "@kban/board-ui/CardModal";
import { CardSearch } from "@kban/board-ui/CardSearch";
import { DocumentsView } from "@kban/board-ui/Documents";
import { EnterKeyDialog, KeyPrompt } from "@kban/board-ui/KeyForms";
import { ListView } from "@kban/board-ui/ListView";
import { StatsView } from "@kban/board-ui/StatsView";
import { SyncStatus } from "@kban/board-ui/SyncStatus";
import { ReadOnlyContext } from "@kban/board-ui/lib/readonly";
import { CardRunContext, EditableText } from "@kban/board-ui/ui";
import type { DesktopProject, MenuCommand } from "../ipc/contract";
import { kban } from "./bridge";
import { boardContextMenu } from "./board-menu";
import { attachedSession, localCardRuns } from "./card-session";
import { useAgentStatuses } from "./statuses";
import { useBoard } from "./useBoard";

export type ProjectViewKind = ProjectRoute["view"];

const TABS = [
  { kind: "board", label: "Board" },
  { kind: "list", label: "List" },
  { kind: "docs", label: "Documents" },
  { kind: "activity", label: "Activity" },
  { kind: "stats", label: "Stats" },
] as const;

/** Each pane's title, icon, and narrowest and default widths. The board's column takes the rest of the window when it's shown. */
const PANE_SIZES: Record<Pane, Omit<LayoutPane, "node">> = {
  board: { id: "board", label: "Board", icon: SquareKanban, min: 320, width: 640 },
  chat: { id: "chat", label: "Agents", icon: Bot, min: 280, width: 380 },
  terminal: { id: "terminal", label: "Terminal", icon: SquareTerminal, min: 260, width: 540 },
  code: { id: "code", label: "Code", icon: CodeXml, min: 360, width: 640 },
  commands: { id: "commands", label: "Commands", icon: Command, min: 230, width: 300 },
  github: { id: "github", label: "Pull requests", icon: GitPullRequest, min: 280, width: 400 },
};

const LAYOUT_KEY = "kban.paneLayout";

/** Runs `fn` once React has drawn what the current changes show. */
const afterRender = (fn: () => void) => requestAnimationFrame(() => requestAnimationFrame(fn));

function CardRuns({ projectId, cards, children }: { projectId: string; cards: Doc["cards"]; children: ReactNode }) {
  const statuses = useAgentStatuses();
  const runs = useMemo(() => localCardRuns(projectId, cards, statuses.values()), [projectId, cards, statuses]);
  return <CardRunContext.Provider value={runs}>{children}</CardRunContext.Provider>;
}

/** One project: its board, list, documents, activity and stats, synced through the main process, beside its agent chat, terminal, code, pull requests and commands. */
export function ProjectView({
  project,
  view,
  onView,
  palette,
  focusSession: focusFromApp = null,
  focusCard = null,
}: {
  project: DesktopProject;
  view: ProjectViewKind;
  onView: (view: ProjectViewKind) => void;
  palette: PaletteProps | null;
  /** A session to show in the chat panel, e.g. one the all-projects board opened. */
  focusSession?: { id: string } | null;
  /** A card to open, e.g. one a notification was about. Opened once the board has it. */
  focusCard?: { id: string } | null;
}) {
  const { doc, status, peers, pendingCount, keyProblem, readOnly, rejected, dispatch, subscribeActivity, setKey } = useBoard(project.id);
  const [openCardId, setOpenCardId] = useState<string | null>(null);
  const [enterKeyOpen, setEnterKeyOpen] = useState(false);
  // The app's workspace has loaded by now; panes saved only in localStorage are from before it kept them.
  const [panes, setPanes] = useState<Panes>(() => savedWorkspace().panes ?? loadPanes(localStorage));
  // Panes the user closed, most recent last, for File > Reopen Closed Pane.
  const [closedPanes, setClosedPanes] = useState<Pane[]>([]);
  const showPane = useCallback((pane: Pane, open: boolean) => {
    setPanes((current) => {
      const next = setPane(current, pane, open);
      saveWorkspace({ panes: next });
      return next;
    });
    setClosedPanes((list) => [...list.filter((p) => p !== pane), ...(open ? [] : [pane])]);
  }, []);
  const focusPane = (pane: Pane) => {
    showPane(pane, true);
    afterRender(() => {
      const el = document.querySelector<HTMLElement>(`.desk-layout-pane[data-pane="${pane}"]`);
      const input = el?.querySelector<HTMLTextAreaElement>(".terminal-tab-panel.is-active textarea, .chat-composer textarea");
      const row = el?.querySelector<HTMLElement>('[data-roving-item][tabindex="0"]:not([role="radio"])');
      (input ?? row ?? el?.querySelector<HTMLElement>(".code-tree, .gh-body") ?? el)?.focus();
    });
  };
  // Where the panes sit, shown or not: columns, and panes stacked in them.
  const [layout, setLayout] = useState<Layout>(() => loadLayout(localStorage, LAYOUT_KEY));
  const [layoutReset, setLayoutReset] = useState<object | null>(null);
  const changeLayout = useCallback((next: Layout) => {
    setLayout(next);
    saveLayout(localStorage, LAYOUT_KEY, next);
  }, []);
  const reopenable = [...closedPanes].reverse().find((p) => !panes[p]) ?? null;
  // A new object opens the card search (Edit > Find Cards…).
  const [searchRequest, setSearchRequest] = useState<object | null>(null);
  const [focusSession, setFocusSession] = useState<{ id: string } | null>(null);
  const showSession = (id: string) => {
    showPane("chat", true);
    setFocusSession({ id });
  };
  useEffect(() => {
    if (!focusFromApp) return;
    showPane("chat", true);
    setFocusSession(focusFromApp);
  }, [focusFromApp, showPane]);
  // Board-ui builds links from the web paths; the app's navigate() turns them back into views.
  const base = projectPath(project.id, doc?.title ?? project.title);

  useEffect(() => {
    if (!readOnly) setEnterKeyOpen(false);
  }, [readOnly]);
  useEffect(() => setOpenCardId(null), [project.id]);

  // Opening a card with an agent attached also shows that agent's session in the chat pane.
  const docRef = useRef(doc);
  docRef.current = doc;
  // Enter opens a contained dialog. When it unmounts, continue at the same card
  // unless focus has already moved to another pane.
  const cardTrigger = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (openCardId) return;
    if (document.activeElement === document.body) cardTrigger.current?.focus();
    cardTrigger.current = null;
  }, [openCardId]);
  const openCard = useCallback(
    (id: string) => {
      const trigger = document.activeElement;
      cardTrigger.current = trigger instanceof HTMLElement && trigger.dataset.cardId === id ? trigger : null;
      setOpenCardId(id);
      const card = docRef.current?.cards[id];
      if (!card?.run) return;
      void kban.invoke("agents:list", { cardId: id }).then((sessions) => {
        const sessionId = attachedSession(card, sessions);
        if (!sessionId) return;
        showPane("chat", true);
        setFocusSession({ id: sessionId });
      });
    },
    [showPane],
  );
  // Each request opens its card once, when the board has loaded it.
  const openedFocus = useRef<object | null>(null);
  const focusCardLoaded = !!(focusCard && doc?.cards[focusCard.id]);
  useEffect(() => {
    if (!focusCard || !focusCardLoaded || openedFocus.current === focusCard) return;
    openedFocus.current = focusCard;
    openCard(focusCard.id);
  }, [focusCard, focusCardLoaded, openCard]);
  const cardFor = useCallback((number: number) => {
    const card = Object.values(docRef.current?.cards ?? {}).find((c) => c.number === number);
    return card ? { id: card.id, title: card.title } : null;
  }, []);
  const openCardEntry = useMemo(() => {
    if (!doc || !openCardId) return null;
    const card = doc.cards[openCardId];
    const column = doc.columns.find((c) => c.cardIds.includes(openCardId));
    return card && column ? { card, column } : null;
  }, [doc, openCardId]);

  useEffect(() => {
    void kban.invoke("app:setMenuState", { section: view.kind, panes, canReopenPane: !!reopenable });
  }, [view.kind, panes, reopenable]);

  // The menu bar's commands for the project on screen; the app handles the others.
  const onCommand = useRef<(command: MenuCommand) => void>(() => {});
  onCommand.current = (command) => {
    if (command.startsWith("section:")) {
      showPane("board", true);
      onView({ kind: command.slice("section:".length) as ProjectViewKind["kind"] } as ProjectViewKind);
    } else if (command.startsWith("pane:")) {
      const pane = command.slice("pane:".length) as Pane;
      showPane(pane, !panes[pane]);
    } else if (command === "reset-panes") {
      changeLayout(DEFAULT_LAYOUT);
      setLayoutReset({});
    } else if (command === "reopen-pane") {
      if (reopenable) showPane(reopenable, true);
    } else if (command === "close-pane") {
      // The pane with focus closes; an open card closes first. With no pane focused, or only one shown, the window closes.
      const pane = document.activeElement?.closest<HTMLElement>("[data-pane]")?.dataset.pane as Pane | undefined;
      if (pane === "board" && openCardId) setOpenCardId(null);
      else if (pane && panes[pane] && PANES.filter((p) => panes[p]).length > 1) showPane(pane, false);
      else void kban.invoke("app:closeWindow");
    } else if (command === "find") {
      showPane("board", true);
      setOpenCardId(null);
      if (view.kind === "docs") onView({ kind: "board" });
      setSearchRequest({});
      // Only this once: the search mounting again later (back from Documents) shouldn't open it.
      afterRender(() => setSearchRequest(null));
    } else if (command === "new-card") {
      showPane("board", true);
      setOpenCardId(null);
      const list = view.kind === "list";
      if (!list) onView({ kind: "board" });
      // Once the board is drawn, the first open column's "Add card" opens its composer.
      afterRender(() =>
        document
          .querySelector<HTMLElement>(list ? ".desk-board-pane .list-section-add" : ".desk-board-pane .column:not(.is-collapsed) .add-card")
          ?.click(),
      );
    } else if (command === "new-chat") {
      showPane("chat", true);
      // An id no session has shows the sessions list, with the composer for a new chat.
      setFocusSession({ id: "" });
      afterRender(() => document.querySelector<HTMLElement>('[data-pane="chat"] textarea')?.focus());
    }
  };
  useEffect(() => kban.on("menu:command", (command) => onCommand.current(command)), []);

  const cardModal = doc && view.kind !== "docs" && openCardEntry && (
    <CardModal
      key={openCardEntry.card.id}
      contained
      card={openCardEntry.card}
      column={openCardEntry.column}
      columns={doc.columns}
      cards={doc.cards}
      labelColors={doc.labelColors}
      dispatch={dispatch}
      onClose={() => setOpenCardId(null)}
      actions={
        readOnly ? null : (
          <CardAgent
            projectId={project.id}
            card={openCardEntry.card}
            onOpenSession={(id) => {
              setOpenCardId(null);
              showSession(id);
            }}
          />
        )
      }
    />
  );

  return (
    <ReadOnlyContext.Provider value={readOnly}>
      <div className="desk-workspace">
        <header className="desk-titlebar desk-project-bar">
          {/* The project's title, and its description beneath it like a window subtitle. The board pane doesn't repeat them. */}
          {doc?.initialized ? (
            <div className="desk-project-heading">
              {readOnly && !doc.title ? (
                <span className="desk-project-name">Untitled project</span>
              ) : (
                <EditableText
                  value={doc.title}
                  placeholder="Untitled project"
                  ariaLabel="Project title"
                  className="desk-project-name"
                  maxLength={LIMITS.title}
                  onCommit={(title) => dispatch({ type: "updateProject", title })}
                />
              )}
              <EditableText
                value={doc.description}
                placeholder="Add a description…"
                ariaLabel="Project description"
                className="desk-project-subtitle"
                multiline
                maxLength={LIMITS.description}
                onCommit={(description) => dispatch({ type: "updateProject", description })}
              />
            </div>
          ) : (
            <div className="desk-project-heading">
              <span className="desk-project-name">{project.title}</span>
            </div>
          )}
          <div className="desk-project-actions">
            <SyncStatus status={status} peers={peers} pending={pendingCount} readOnly={readOnly} rejected={rejected} />
            <PlanUsageMeter projectId={project.id} />
            <SupervisorControls
              projectId={project.id}
              disabled={status !== "open" || readOnly}
              onFocus={showSession}
            />
            {readOnly && (
              <button type="button" className="btn btn-sm" onClick={() => setEnterKeyOpen(true)}>
                <KeyRound size={14} />
                Enter key
              </button>
            )}
            <PaneToggles panes={panes} showPane={showPane} />
            <OpenInVSCode projectId={project.id} />
            <a className="btn btn-sm btn-ghost" href={`${project.origin}${base}`} target="_blank" rel="noreferrer" title="Open on the web">
              <ExternalLink size={14} />
            </a>
          </div>
        </header>

        {status === "offline" && (
          <div className="desk-offline" role="status">
            <WifiOff size={14} />
            Offline. Reconnecting… Agents pause until the board is back.
          </div>
        )}

        <PaneLayout
          widthsKey="kban.paneWidths"
          heightsKey="kban.paneHeights"
          flex="board"
          columns={layout}
          resetRequest={layoutReset}
          onMove={(pane, target, edge) => changeLayout(movePane(layout, pane as Pane, target as Pane, edge))}
          onClose={(pane) => showPane(pane as Pane, false)}
          panes={([
        panes.board && {
          ...PANE_SIZES.board,
          node: (
        // The card dialog covers only this pane: the board behind it is inert, the other panes stay usable.
        <div className="desk-board-pane">
        <div
          className="desk-project-view"
          inert={!!cardModal}
          onContextMenu={(e) =>
            doc &&
            boardContextMenu(e, {
              projectId: project.id,
              doc,
              readOnly,
              dispatch,
              openCard,
              showSession,
            })
          }
        >
        {status === "locked" ? (
          <KeyPrompt problem={keyProblem} onKey={setKey} />
        ) : !doc ? (
          <BoardSkeleton />
        ) : !doc.initialized ? (
          <div className="desk-empty">
            <h1>This board is empty</h1>
            <p>Nobody has set it up yet. Open it on the web to choose its columns.</p>
          </div>
        ) : (
          <>
            <div className="desk-board-toolbar">
              <nav className="desk-view-switcher" aria-label="Project sections">
                {TABS.map((tab) => (
                  <button
                    key={tab.kind}
                    type="button"
                    className={`desk-view-switcher-item${view.kind === tab.kind ? " is-active" : ""}`}
                    aria-current={view.kind === tab.kind ? "page" : undefined}
                    onClick={() => onView({ kind: tab.kind })}
                  >
                    {tab.label}
                    {tab.kind === "docs" && doc.documentIds.length > 0 && <span className="tab-count">{doc.documentIds.length}</span>}
                  </button>
                ))}
              </nav>
              {view.kind !== "docs" && <CardSearch contained doc={doc} onOpenCard={openCard} openRequest={searchRequest} />}
            </div>

            <div className="desk-view">
            {view.kind === "board" || view.kind === "list" ? (
              <CardRuns projectId={project.id} cards={doc.cards}>
                {view.kind === "board" ? (
                  <BoardView projectId={project.id} doc={doc} dispatch={dispatch} onOpenCard={openCard} />
                ) : (
                  <ListView projectId={project.id} doc={doc} dispatch={dispatch} onOpenCard={openCard} />
                )}
              </CardRuns>
            ) : view.kind === "activity" ? (
              <ActivityView projectId={project.id} doc={doc} basePath={base} subscribeActivity={subscribeActivity} onOpenCard={openCard} />
            ) : view.kind === "stats" ? (
              <StatsView projectId={project.id} doc={doc} subscribeActivity={subscribeActivity} />
            ) : (
              <DocumentsView basePath={`${base}/docs`} doc={doc} documentId={view.documentId} dispatch={dispatch} />
            )}
            </div>
          </>
        )}
        </div>
        {cardModal}
        </div>
          ),
        },
        panes.chat && { ...PANE_SIZES.chat, node: <ChatPanel project={project} focus={focusSession} supervisor /> },
        panes.terminal && {
          ...PANE_SIZES.terminal,
          node: <TerminalPanel key={project.id} project={project} />,
        },
        panes.code && {
          ...PANE_SIZES.code,
          node: <CodePanel key={project.id} project={project} />,
        },
        panes.github && {
          ...PANE_SIZES.github,
          node: (
            <GithubPanel
              key={project.id}
              project={project}
              cardFor={cardFor}
              onOpenCard={(id) => {
                showPane("board", true);
                openCard(id);
              }}
            />
          ),
        },
        panes.commands && {
          ...PANE_SIZES.commands,
          node: (
            <CommandsPane
              key={project.id}
              projectId={project.id}
              disabled={status !== "open" || readOnly}
              onFocus={showSession}
            />
          ),
        },
          ] as (LayoutPane | false)[]).filter((pane): pane is LayoutPane => !!pane)}
        />

        {palette && (
          <CommandPalette
            key={project.id}
            {...palette}
            project={{
              id: project.id,
              doc,
              panes: PANE_SIZES,
              canSend: status === "open" && !readOnly,
              onSession: showSession,
              onCard: (id) => {
                showPane("board", true);
                if (view.kind === "docs") onView({ kind: "board" });
                openCard(id);
              },
              onPane: focusPane,
            }}
          />
        )}
        {enterKeyOpen && (
          <EnterKeyDialog problem={keyProblem} onKey={setKey} onClose={() => setEnterKeyOpen(false)} />
        )}
      </div>
    </ReadOnlyContext.Provider>
  );
}
