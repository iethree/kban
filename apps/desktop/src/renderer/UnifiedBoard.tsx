import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { CircleAlert, X } from "lucide-react";
import type { CardRun, Op } from "@kban/shared/types";
import { BoardSkeleton, BoardView } from "@kban/board-ui/BoardView";
import { CardModal } from "@kban/board-ui/CardModal";
import { CardSearch } from "@kban/board-ui/CardSearch";
import { MediaUploadContext } from "@kban/board-ui/lib/media";
import { ReadOnlyContext } from "@kban/board-ui/lib/readonly";
import { CardProjectContext, CardRunContext, type CardProjectInfo } from "@kban/board-ui/ui";
import type { DesktopProject } from "../ipc/contract";
import { cardContextMenu, columnContextMenu, wantsTextMenu } from "./board-menu";
import { localCardRuns } from "./card-session";
import { CardAgent } from "./chat/CardAgent";
import { projectUploader } from "./media-upload";
import { useAgentStatuses } from "./statuses";
import { boardNotices, mergeBoards, routeOp, splitCardId, unifiedCardId, writableProjects, type BoardSource } from "./unified-board";
import { CONNECTING, useBoards } from "./useBoard";
import "./unified-board.css";

const NEW_CARD_KEY = "kban.unifiedNewCardProject";

const list = (names: string[]) => names.join(", ");

/**
 * Every project's cards on one board, in the shared columns Backlog, To do, In progress, Done and
 * Cancelled. Each board stays in sync on its own; edits made here go to the card's own board.
 */
export function UnifiedBoard({
  projects,
  onOpenSession,
}: {
  projects: DesktopProject[];
  /** Shows an agent session, in its project. */
  onOpenSession: (projectId: string, sessionId: string) => void;
}) {
  const ids = useMemo(() => projects.map((p) => p.id), [projects]);
  const { states, dispatch: dispatchTo } = useBoards(ids);
  const sources = useMemo<BoardSource[]>(
    () => projects.map((p) => ({ projectId: p.id, title: p.title, state: states.get(p.id) ?? CONNECTING })),
    [projects, states],
  );
  const sourceMap = useMemo(() => new Map(sources.map((s) => [s.projectId, s])), [sources]);
  const board = useMemo(() => mergeBoards(sources), [sources]);
  const notices = useMemo(() => boardNotices(sources), [sources]);
  const writable = useMemo(() => writableProjects(sources), [sources]);

  // New cards go to a project picked here, remembered across launches.
  const [picked, setPicked] = useState<string | null>(() => localStorage.getItem(NEW_CARD_KEY));
  const newCardProject = picked && writable.includes(picked) ? picked : (writable[0] ?? null);
  const pick = (id: string) => {
    setPicked(id);
    localStorage.setItem(NEW_CARD_KEY, id);
  };

  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => setError(null), 6000);
    return () => clearTimeout(t);
  }, [error]);

  // The board's columns are memoized on dispatch, so it stays the same function and reads the latest boards.
  const routing = useRef({ board, sources: sourceMap, newCardProject });
  routing.current = { board, sources: sourceMap, newCardProject };
  const dispatch = useCallback(
    (op: Op) => {
      const routed = routeOp(op, routing.current);
      if (!routed) return;
      if (routed.ok) dispatchTo(routed.projectId, routed.op);
      else setError(routed.error);
    },
    [dispatchTo],
  );

  // The open card, by its own project and id; the dialog edits that board directly.
  const [open, setOpen] = useState<{ projectId: string; cardId: string } | null>(null);
  const cardTrigger = useRef<HTMLElement | null>(null);
  const openCard = useCallback((id: string) => {
    const at = splitCardId(id);
    if (!at) return;
    const trigger = document.activeElement;
    cardTrigger.current = trigger instanceof HTMLElement && trigger.dataset.cardId === id ? trigger : null;
    setOpen(at);
  }, []);
  // Back on the board, focus returns to the card that opened, unless it already went elsewhere.
  useEffect(() => {
    if (open) return;
    if (document.activeElement === document.body) cardTrigger.current?.focus();
    cardTrigger.current = null;
  }, [open]);

  const openSource = open ? sourceMap.get(open.projectId) : undefined;
  const openDoc = openSource?.state.doc;
  const openCardEntry = useMemo(() => {
    if (!open || !openDoc) return null;
    const card = openDoc.cards[open.cardId];
    const column = openDoc.columns.find((c) => c.cardIds.includes(open.cardId));
    return card && column ? { card, column } : null;
  }, [open, openDoc]);
  const openReadOnly = !!openSource?.state.readOnly;
  const openProject = open ? board.projects.get(unifiedCardId(open.projectId, open.cardId)) : undefined;
  const openDispatch = useCallback((op: Op) => open && dispatchTo(open.projectId, op), [open, dispatchTo]);
  const uploader = useMemo(() => (open ? projectUploader(open.projectId) : null), [open]);

  const cardModal = open && openDoc && openCardEntry && (
    <ReadOnlyContext.Provider value={openReadOnly}>
      <MediaUploadContext.Provider value={uploader}>
        <CardModal
          key={`${open.projectId}:${open.cardId}`}
          contained
          card={openCardEntry.card}
          column={openCardEntry.column}
          columns={openDoc.columns}
          cards={openDoc.cards}
          labelColors={openDoc.labelColors}
          dispatch={openDispatch}
          onClose={() => setOpen(null)}
          actions={
            <>
              <div className="side-field">
                <span className="side-label">Project</span>
                <span className="side-value unified-card-project">
                  <span className="card-project-dot" aria-hidden style={{ "--project": openProject?.color } as CSSProperties} />
                  {openProject?.title || openSource?.title}
                </span>
              </div>
              {!openReadOnly && (
                <CardAgent
                  projectId={open.projectId}
                  card={openCardEntry.card}
                  onOpenSession={(sessionId) => {
                    setOpen(null);
                    onOpenSession(open.projectId, sessionId);
                  }}
                />
              )}
            </>
          }
        />
      </MediaUploadContext.Provider>
    </ReadOnlyContext.Provider>
  );

  // Agents' states on this Mac, for the cards' run badges, as each project's board shows them.
  const statuses = useAgentStatuses();
  const runs = useMemo(() => {
    const merged = new Map<string, { run: CardRun; live: boolean }>();
    for (const source of sources) {
      const doc = source.state.doc;
      if (!doc?.initialized) continue;
      for (const [cardId, run] of localCardRuns(source.projectId, doc.cards, statuses.values())) {
        merged.set(unifiedCardId(source.projectId, cardId), run);
      }
    }
    return merged;
  }, [sources, statuses]);
  const cardProjects: ReadonlyMap<string, CardProjectInfo> = board.projects;

  const onContextMenu = (event: MouseEvent) => {
    const target = event.target as Element;
    if (wantsTextMenu(target)) return;
    const cardEl = target.closest<HTMLElement>("[data-card-id]");
    const at = cardEl ? splitCardId(cardEl.dataset.cardId!) : null;
    if (cardEl) {
      const source = at && sourceMap.get(at.projectId);
      const doc = source?.state.doc;
      const card = at && doc?.cards[at.cardId];
      if (!at || !source || !doc || !card) return;
      cardContextMenu(event, card, {
        projectId: at.projectId,
        doc,
        readOnly: source.state.readOnly || source.state.status === "locked",
        dispatch: (op) => dispatchTo(at.projectId, op),
        openCard: (cardId) => openCard(unifiedCardId(at.projectId, cardId)),
        showSession: (sessionId) => onOpenSession(at.projectId, sessionId),
      });
      return;
    }
    columnContextMenu(event, { doc: board.doc, readOnly: !newCardProject, dispatch, fixedColumns: true });
  };

  const anyLoaded = sources.some((s) => s.state.doc?.initialized);
  const stillLoading = notices.loading.length === sources.length;

  return (
    <div className="desk-board-pane unified-board">
      <div className="desk-project-view" inert={!!cardModal} onContextMenu={onContextMenu}>
        <div className="desk-board-toolbar unified-toolbar">
          <label className="unified-new-card">
            <span>New cards in</span>
            <select
              className="select unified-new-card-select"
              value={newCardProject ?? ""}
              disabled={writable.length === 0}
              onChange={(e) => pick(e.target.value)}
              aria-label="Project for new cards"
            >
              {writable.length === 0 && <option value="">No project can take cards</option>}
              {writable.map((id) => (
                <option key={id} value={id}>
                  {sourceMap.get(id)!.state.doc?.title || sourceMap.get(id)!.title}
                </option>
              ))}
            </select>
          </label>
          {anyLoaded && <CardSearch contained doc={board.doc} onOpenCard={openCard} />}
        </div>
        <BoardStatus notices={notices} />
        {error && (
          <div className="unified-error" role="alert">
            <CircleAlert size={14} />
            <span>{error}</span>
            <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => setError(null)}>
              <X size={14} />
            </button>
          </div>
        )}
        <div className="desk-view">
          {!anyLoaded && stillLoading ? (
            <BoardSkeleton />
          ) : (
            <CardProjectContext.Provider value={cardProjects}>
              <CardRunContext.Provider value={runs}>
                <BoardView projectId="all-projects" doc={board.doc} dispatch={dispatch} onOpenCard={openCard} fixedColumns />
              </CardRunContext.Provider>
            </CardProjectContext.Provider>
          )}
        </div>
      </div>
      {cardModal}
    </div>
  );
}

/** Which boards are still loading, offline, locked, read-only or not set up. Nothing when all are there. */
function BoardStatus({ notices }: { notices: ReturnType<typeof boardNotices> }) {
  const parts = [
    notices.loading.length > 0 && `Loading ${list(notices.loading)}…`,
    notices.offline.length > 0 && `${list(notices.offline)} offline: showing the last cards seen, edits send when back.`,
    notices.locked.length > 0 && `${list(notices.locked)} need${notices.locked.length === 1 ? "s" : ""} a key: open the project to enter one.`,
    notices.readOnly.length > 0 && `${list(notices.readOnly)} read-only.`,
    notices.empty.length > 0 && `${list(notices.empty)} not set up yet.`,
  ].filter((p): p is string => !!p);
  if (!parts.length) return null;
  return (
    <div className={`unified-status${notices.offline.length || notices.locked.length ? " is-warning" : ""}`} role="status">
      {parts.map((p) => (
        <span key={p}>{p}</span>
      ))}
    </div>
  );
}
