import { useCallback, useEffect, useMemo, useState } from "react";
import { Bot, ExternalLink, KeyRound, WifiOff } from "lucide-react";
import { CardAgent } from "./chat/CardAgent";
import { ChatPanel } from "./chat/ChatPanel";
import { SpendLabel } from "./SpendLabel";
import { SupervisorControls } from "./SupervisorControls";
import { LIMITS } from "@kban/shared/types";
import { projectPath, type ProjectRoute } from "@kban/shared/urls";
import { ActivityView } from "@kban/board-ui/ActivityView";
import { BoardSkeleton, BoardView } from "@kban/board-ui/BoardView";
import { CardModal } from "@kban/board-ui/CardModal";
import { DocumentsView } from "@kban/board-ui/Documents";
import { EnterKeyDialog, KeyPrompt } from "@kban/board-ui/KeyForms";
import { ListView } from "@kban/board-ui/ListView";
import { StatsView } from "@kban/board-ui/StatsView";
import { SyncStatus } from "@kban/board-ui/SyncStatus";
import { ReadOnlyContext } from "@kban/board-ui/lib/readonly";
import { EditableText } from "@kban/board-ui/ui";
import type { DesktopProject } from "../ipc/contract";
import { useBoard } from "./useBoard";

export type ProjectViewKind = ProjectRoute["view"];

const TABS = [
  { kind: "board", label: "Board" },
  { kind: "list", label: "List" },
  { kind: "docs", label: "Documents" },
  { kind: "activity", label: "Activity" },
  { kind: "stats", label: "Stats" },
] as const;

/** One project's board, list, documents, activity and stats, synced through the main process. */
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
  const { doc, status, peers, pendingCount, keyProblem, readOnly, dispatch, subscribeActivity, setKey } = useBoard(project.id);
  const [openCardId, setOpenCardId] = useState<string | null>(null);
  const [enterKeyOpen, setEnterKeyOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(() => {
    try {
      return localStorage.getItem("kban.chatOpen") !== "0";
    } catch {
      return true;
    }
  });
  const [focusSession, setFocusSession] = useState<{ id: string } | null>(null);
  useEffect(() => {
    if (!focusFromApp) return;
    setChatOpen(true);
    setFocusSession(focusFromApp);
  }, [focusFromApp]);
  const toggleChat = (open: boolean) => {
    setChatOpen(open);
    try {
      localStorage.setItem("kban.chatOpen", open ? "1" : "0");
    } catch {}
  };
  // Board-ui builds links from the web paths; the app's navigate() turns them back into views.
  const base = projectPath(project.id, doc?.title ?? project.title);

  useEffect(() => {
    if (!readOnly) setEnterKeyOpen(false);
  }, [readOnly]);
  useEffect(() => setOpenCardId(null), [project.id]);

  const openCard = useCallback((id: string) => setOpenCardId(id), []);
  const openCardEntry = useMemo(() => {
    if (!doc || !openCardId) return null;
    const card = doc.cards[openCardId];
    const column = doc.columns.find((c) => c.cardIds.includes(openCardId));
    return card && column ? { card, column } : null;
  }, [doc, openCardId]);

  return (
    <ReadOnlyContext.Provider value={readOnly}>
      <div className={`desk-project-split${chatOpen ? " has-chat" : ""}`}>
      <div className="desk-project-view">
        <header className="desk-titlebar desk-project-bar">
          <span className="desk-project-name">{doc?.initialized ? doc.title || "Untitled project" : project.title}</span>
          <div className="desk-project-actions">
            <SyncStatus status={status} peers={peers} pending={pendingCount} readOnly={readOnly} />
            <SpendLabel projectId={project.id} />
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
            <button
              type="button"
              className={`btn btn-sm btn-ghost${chatOpen ? " is-active" : ""}`}
              onClick={() => toggleChat(!chatOpen)}
              aria-pressed={chatOpen}
              title="Agents"
            >
              <Bot size={14} />
            </button>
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
            <div className="project-header">
              <div className="project-heading">
                <EditableText
                  value={doc.title}
                  placeholder="Untitled project"
                  ariaLabel="Project title"
                  className="project-title"
                  maxLength={LIMITS.title}
                  onCommit={(title) => dispatch({ type: "updateProject", title })}
                />
                <EditableText
                  value={doc.description}
                  placeholder="Add a description…"
                  ariaLabel="Project description"
                  className="project-description"
                  multiline
                  maxLength={LIMITS.description}
                  onCommit={(description) => dispatch({ type: "updateProject", description })}
                />
              </div>
              <nav className="tabs" aria-label="Project sections">
                {TABS.map((tab) => (
                  <button
                    key={tab.kind}
                    type="button"
                    className={`tab${view.kind === tab.kind ? " is-active" : ""}`}
                    aria-current={view.kind === tab.kind ? "page" : undefined}
                    onClick={() => onView({ kind: tab.kind })}
                  >
                    {tab.label}
                    {tab.kind === "docs" && doc.documentIds.length > 0 && <span className="tab-count">{doc.documentIds.length}</span>}
                  </button>
                ))}
              </nav>
            </div>

            <div className="desk-view">
            {view.kind === "board" ? (
              <BoardView doc={doc} dispatch={dispatch} onOpenCard={openCard} />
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

        {doc && view.kind !== "docs" && openCardEntry && (
          <CardModal
            key={openCardEntry.card.id}
            card={openCardEntry.card}
            column={openCardEntry.column}
            columns={doc.columns}
            cards={doc.cards}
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
        )}

        {enterKeyOpen && (
          <EnterKeyDialog problem={keyProblem} onKey={setKey} onClose={() => setEnterKeyOpen(false)} />
        )}
      </div>
      {chatOpen && <ChatPanel project={project} focus={focusSession} onClose={() => toggleChat(false)} />}
      </div>
    </ReadOnlyContext.Provider>
  );
}
