import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bot, CodeXml, ExternalLink, GitPullRequest, KeyRound, SquareKanban, SquareTerminal, WifiOff } from "lucide-react";
import { CardAgent } from "./chat/CardAgent";
import { ChatPanel } from "./chat/ChatPanel";
import { TerminalPanel } from "./terminal/TerminalPanel";
import { CodePanel } from "./code/CodePanel";
import { GithubPanel } from "./github/GithubPanel";
import { loadPanes, setPane, type Pane, type Panes } from "./panes";
import { savedWorkspace, saveWorkspace } from "./workspace";
import { PaneSplit, type SplitPane } from "./PaneSplit";
import { PlanUsageMeter } from "./PlanUsageMeter";
import { SpendLabel } from "./SpendLabel";
import { SupervisorControls } from "./SupervisorControls";
import { OpenInVSCode } from "./OpenInVSCode";
import { LIMITS } from "@kban/shared/types";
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
import { EditableText } from "@kban/board-ui/ui";
import type { DesktopProject } from "../ipc/contract";
import { kban } from "./bridge";
import { attachedSession } from "./card-session";
import { useBoard } from "./useBoard";

export type ProjectViewKind = ProjectRoute["view"];

const TABS = [
  { kind: "board", label: "Board" },
  { kind: "list", label: "List" },
  { kind: "docs", label: "Documents" },
  { kind: "activity", label: "Activity" },
  { kind: "stats", label: "Stats" },
] as const;

const PANE_BUTTONS = [
  { pane: "board", label: "the board", icon: SquareKanban },
  { pane: "chat", label: "agents", icon: Bot },
  { pane: "terminal", label: "the terminal", icon: SquareTerminal },
  { pane: "code", label: "the code", icon: CodeXml },
  { pane: "github", label: "pull requests", icon: GitPullRequest },
] as const;

/** Each pane's narrowest and default widths. The board takes the rest of the window when it's shown. */
const PANE_SIZES: Record<Pane, Omit<SplitPane, "node">> = {
  board: { id: "board", label: "board", min: 320, width: 640 },
  chat: { id: "chat", label: "agents", min: 280, width: 380 },
  terminal: { id: "terminal", label: "terminal", min: 260, width: 540 },
  code: { id: "code", label: "code", min: 360, width: 640 },
  github: { id: "github", label: "pull requests", min: 280, width: 400 },
};

/** One project: its board, list, documents, activity and stats, synced through the main process, beside its agent chat, terminal, code and pull request panes. */
export function ProjectView({
  project,
  view,
  onView,
  focusSession: focusFromApp = null,
}: {
  project: DesktopProject;
  view: ProjectViewKind;
  onView: (view: ProjectViewKind) => void;
  /** A session to show in the chat panel, e.g. one the all-projects board opened. */
  focusSession?: { id: string } | null;
}) {
  const { doc, status, peers, pendingCount, keyProblem, readOnly, rejected, dispatch, subscribeActivity, setKey } = useBoard(project.id);
  const [openCardId, setOpenCardId] = useState<string | null>(null);
  const [enterKeyOpen, setEnterKeyOpen] = useState(false);
  // The app's workspace has loaded by now; panes saved only in localStorage are from before it kept them.
  const [panes, setPanes] = useState<Panes>(() => savedWorkspace().panes ?? loadPanes(localStorage));
  const showPane = useCallback((pane: Pane, open: boolean) => {
    setPanes((current) => {
      const next = setPane(current, pane, open);
      saveWorkspace({ panes: next });
      return next;
    });
  }, []);
  const toggleChat = (open: boolean) => showPane("chat", open);
  const [focusSession, setFocusSession] = useState<{ id: string } | null>(null);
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
  const openCard = useCallback(
    (id: string) => {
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
              toggleChat(true);
              setFocusSession({ id });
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
            <SpendLabel projectId={project.id} />
            <PlanUsageMeter />
            <SupervisorControls
              projectId={project.id}
              disabled={status !== "open" || readOnly}
              onFocus={(id) => {
                toggleChat(true);
                setFocusSession({ id });
              }}
            />
            {readOnly && (
              <button type="button" className="btn btn-sm" onClick={() => setEnterKeyOpen(true)}>
                <KeyRound size={14} />
                Enter key
              </button>
            )}
            <div className="desk-pane-toggles" role="group" aria-label="Panes">
              {PANE_BUTTONS.map(({ pane, label, icon: Icon }) => (
                <button
                  key={pane}
                  type="button"
                  className={`btn btn-sm btn-ghost${panes[pane] ? " is-active" : ""}`}
                  onClick={() => showPane(pane, !panes[pane])}
                  aria-pressed={panes[pane]}
                  title={panes[pane] ? `Hide ${label}` : `Show ${label}`}
                >
                  <Icon size={14} />
                </button>
              ))}
            </div>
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

        <PaneSplit
          storageKey="kban.paneWidths"
          flex="board"
          panes={([
        panes.board && {
          ...PANE_SIZES.board,
          node: (
        // The card dialog covers only this pane: the board behind it is inert, the other panes stay usable.
        <div className="desk-board-pane">
        <div className="desk-project-view" inert={!!cardModal}>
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
              {view.kind !== "docs" && <CardSearch contained doc={doc} onOpenCard={openCard} />}
            </div>

            <div className="desk-view">
            {view.kind === "board" ? (
              <BoardView projectId={project.id} doc={doc} dispatch={dispatch} onOpenCard={openCard} />
            ) : view.kind === "list" ? (
              <ListView projectId={project.id} doc={doc} dispatch={dispatch} onOpenCard={openCard} />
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
        panes.chat && { ...PANE_SIZES.chat, node: <ChatPanel project={project} focus={focusSession} onClose={() => toggleChat(false)} /> },
        panes.terminal && {
          ...PANE_SIZES.terminal,
          node: <TerminalPanel key={project.id} project={project} onClose={() => showPane("terminal", false)} />,
        },
        panes.code && {
          ...PANE_SIZES.code,
          node: <CodePanel key={project.id} project={project} onClose={() => showPane("code", false)} />,
        },
        panes.github && {
          ...PANE_SIZES.github,
          node: (
            <GithubPanel
              key={project.id}
              project={project}
              onClose={() => showPane("github", false)}
              cardFor={cardFor}
              onOpenCard={(id) => {
                showPane("board", true);
                openCard(id);
              }}
            />
          ),
        },
          ] as (SplitPane | false)[]).filter((pane): pane is SplitPane => !!pane)}
        />

        {enterKeyOpen && (
          <EnterKeyDialog problem={keyProblem} onKey={setKey} onClose={() => setEnterKeyOpen(false)} />
        )}
      </div>
    </ReadOnlyContext.Provider>
  );
}
