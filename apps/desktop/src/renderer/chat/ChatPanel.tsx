import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  ArrowDown,
  Bot,
  Brain,
  ChevronRight,
  CircleStop,
  CopyPlus,
  ExternalLink,
  Eye,
  GitFork,
  Globe,
  Hammer,
  Maximize2,
  Plus,
  Radar,
  Reply,
  Search,
  SquarePen,
  Terminal,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";
import { rovingItem, useRovingFocus } from "@kban/board-ui/lib/useRovingFocus";
import { RunBadge, RunVisualizer, timeAgo } from "@kban/board-ui/ui";
import type { AgentStatus, DesktopProject, SessionRecord } from "../../ipc/contract";
import { NO_CHOICE, type ModelChoice } from "../../ipc/models";
import { isAgentTool, trackSubagents, usageLabel, type Subagent, type Subagents, type SubagentStatus } from "../../ipc/subagents";
import { kban } from "../bridge";
import { showSessionMenu } from "./session-menu";
import { useAgentStatuses, useMarkSeen } from "../statuses";
import { ImageSource, Thumbnails } from "../images";
import { Composer, type ComposerHandle } from "./Composer";
import { CopyButton } from "./CopyButton";
import { ChatMarkdown } from "./ChatMarkdown";
import {
  activeThinking,
  chatRows,
  composerPlaceholder,
  diffStat,
  durationLabel,
  endShowsWorking,
  imageRefs,
  sessionTitle,
  supervisorFirst,
  toolImagePaths,
  toolLabel,
  toolPath,
  turnRows,
  waitingFor,
  workKind,
  workSummary,
  workTotals,
  type ChatItem,
  type ChatRow,
  type ChatState,
  type InlineImage,
} from "./model";
import { ModelPicker, ProjectModelPicker, useModelDefaults } from "./ModelPicker";
import { ContextMeter } from "./UsageMeter";
import { useSession } from "./useSession";
import { WaitingForYou } from "./WaitingForYou";

/** The project's agent sessions, and a chat with the one picked: streaming replies, tool calls and approvals. */
export function ChatPanel({
  project,
  focus,
  onClose,
  title = "Agents",
  placeholder = "Ask an agent to do something in this repository…",
  supervisor = false,
}: {
  project: DesktopProject;
  /** A session to show, e.g. one just started from a card. A new object each time, so the same id can be shown again. */
  focus?: { id: string } | null;
  /** Without onClose the panel has no close button, e.g. the Director's. */
  onClose?: () => void;
  title?: string;
  placeholder?: string;
  /**
   * The project has a supervisor: its row is pinned first, and until its session exists the row
   * offers to start it, so the project never looks as if it has none. Off for the Director's chat.
   */
  supervisor?: boolean;
}) {
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  // A subagent to show when the picked session opens, from the sessions list.
  const [agentFocus, setAgentFocus] = useState<string | null>(null);
  // Each session's own subagents, for the sessions list.
  const [subagents, setSubagents] = useState<Record<string, Subagent[]>>({});
  const [error, setError] = useState<string | null>(null);
  // The model and effort for the next new chat; forks keep their original's.
  const [choice, setChoice] = useState<ModelChoice>(NO_CHOICE);
  const defaults = useModelDefaults(project.id);

  const reload = useCallback(async () => {
    const list = await kban.invoke("agents:list", { projectId: project.id });
    setSessions(list);
    const found = await kban.invoke("agents:subagents", list.slice(0, SESSIONS_WITH_SUBAGENTS).map((s) => s.id));
    // The transcripts are the latest word; sessions they leave out keep what was seen live.
    setSubagents((live) => ({ ...live, ...found }));
  }, [project.id]);

  useEffect(() => {
    setSelected(null);
    setSubagents({});
    void reload();
    return kban.on("agent:event", (event) => {
      if (event.type === "state" && event.session.projectId === project.id) {
        setSessions((list) =>
          list.some((s) => s.id === event.session.id)
            ? list.map((s) => (s.id === event.session.id ? event.session : s))
            : [event.session, ...list],
        );
      } else if (event.type === "message") {
        setSubagents((all) => {
          const known: Subagents = Object.fromEntries((all[event.sessionId] ?? []).map((s) => [s.toolUseId, s]));
          const next = trackSubagents(known, event.message);
          if (next === known) return all;
          const top = Object.values(next).filter((s) => !s.parentToolUseId);
          return top.length ? { ...all, [event.sessionId]: top } : all;
        });
      }
    });
  }, [project.id, reload]);

  useEffect(() => {
    if (!focus) return;
    setSelected(focus.id);
    setAgentFocus(null);
    void reload();
  }, [focus, reload]);

  const session = sessions.find((s) => s.id === selected) ?? null;

  const start = async (prompt: string, fork?: { from: string; at?: string }) => {
    setError(null);
    const result = await kban.invoke("agents:start", {
      projectId: project.id,
      prompt: prompt || undefined,
      title: prompt.split("\n")[0]!.slice(0, 80),
      ...(fork ? { resume: fork.from, fork: true, resumeAt: fork.at } : choice),
    }).catch((error: unknown) => ({ ok: false as const, error: String(error) }));
    if (!result.ok) {
      setError(result.error);
      return false;
    }
    if (!fork) focusNext.current = ".chat-composer textarea";
    setSessions((list) => [result.session, ...list.filter((s) => s.id !== result.session.id)]);
    setAgentFocus(null);
    setSelected(result.session.id);
    return true;
  };

  // Only move focus on a transition from the list or its Back button. Opening a
  // session elsewhere (for instance from a card) leaves that caller in control.
  const panel = useRef<HTMLElement>(null);
  const focusNext = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!focusNext.current) return;
    panel.current?.querySelector<HTMLElement>(focusNext.current)?.focus();
    focusNext.current = null;
  }, [session?.id]);

  const openSession = (id: string, agent: string | null = null) => {
    focusNext.current = ".chat-log";
    setAgentFocus(agent);
    setSelected(id);
  };
  // Back to the list, at the session just left (its Back button, or Escape in its chat).
  const backToList = () => {
    if (session) focusNext.current = `[data-session-id="${CSS.escape(session.id)}"]`;
    setSelected(null);
  };

  // Plays the project's supervisor, as the header's play button does, then opens its chat.
  const startSupervisor = async () => {
    setError(null);
    const result = await kban.invoke("supervisor:play", project.id);
    if (!result.ok) return setError(result.error);
    await reload();
    if (result.state.sessionId) openSession(result.state.sessionId);
  };

  return (
    <aside ref={panel} className={session ? "chat" : "chat is-list"} aria-label="Agent chat">
      <header className="chat-header">
        {session ? (
          <>
            <button type="button" className="btn btn-ghost btn-sm" onClick={backToList} title="All sessions" aria-label="All sessions" aria-keyshortcuts="Escape">
              <ChevronRight size={14} className="chat-back" />
            </button>
            <strong className={`chat-header-title${session.role === "supervisor" ? " is-supervisor" : ""}`} title={sessionTitle(session)}>
              {session.role === "supervisor" && <Radar size={13} aria-label="Supervisor" />}
              <span>{sessionTitle(session)}</span>
            </strong>
          </>
        ) : (
          <>
            <strong>{title}</strong>
            <span className="chat-header-fill" />
            <ProjectModelPicker projectId={project.id} />
          </>
        )}
        {session && <span className="chat-header-fill" />}
        {session && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              // A new chat starts in the list's composer, so the keyboard goes there too.
              focusNext.current = ".chat-composer textarea";
              setSelected(null);
            }}
            title="New chat"
            aria-label="New chat"
          >
            <Plus size={14} />
          </button>
        )}
        {onClose && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close chat">
            <X size={14} />
          </button>
        )}
      </header>
      {error && <p className="form-error chat-error">{error}</p>}
      {session ? (
        <SessionChat
          key={session.id}
          project={project}
          session={session}
          initialAgent={agentFocus}
          defaults={defaults}
          onFork={(at) => void start("", { from: session.id, at })}
          onBack={backToList}
        />
      ) : (
        <>
          <SessionList
            sessions={sessions}
            subagents={subagents}
            onOpen={openSession}
            {...(supervisor && { onStartSupervisor: startSupervisor })}
          />
          <Composer
            key={project.id}
            projectId={project.id}
            placeholder={placeholder}
            controls={<ModelPicker value={choice} inherited={defaults} onChange={(patch) => setChoice((c) => ({ ...c, ...patch }))} />}
            onSend={start}
          />
        </>
      )}
    </aside>
  );
}

/** How many of the most recent sessions the sessions list shows subagents for. */
const SESSIONS_WITH_SUBAGENTS = 40;
/** How many of a session's subagents the sessions list shows under it; the session's chat has them all. */
const SUBAGENTS_LISTED = 4;

export function SessionList({
  sessions,
  subagents,
  onOpen,
  onStartSupervisor,
}: {
  sessions: SessionRecord[];
  subagents: Record<string, Subagent[]>;
  onOpen: (id: string, agent?: string | null) => void;
  /** Given for a project, which always has a supervisor: until its session exists, its row starts it. */
  onStartSupervisor?: () => Promise<void>;
}) {
  const navigation = useRovingFocus<HTMLUListElement>();
  const statuses = useAgentStatuses();
  const [starting, setStarting] = useState(false);
  const missing = !!onStartSupervisor && !sessions.some((s) => s.role === "supervisor");
  if (!sessions.length && !missing) return <p className="chat-empty">No agent sessions yet. Start one below.</p>;
  const start = async () => {
    setStarting(true);
    try {
      await onStartSupervisor?.();
    } finally {
      setStarting(false);
    }
  };
  return (
    <ul {...navigation} className="chat-sessions">
      {missing && (
        <li className="is-supervisor is-not-started">
          <button {...rovingItem} type="button" disabled={starting} onClick={() => void start()} title="Start the supervisor: it works through the board">
            <span className="chat-session-role">
              <Radar size={12} aria-hidden />
              Supervisor
            </span>
            <span className="chat-session-title">{starting ? "Starting…" : "Not started. Click to start it."}</span>
            <span className="chat-session-meta">It works through the board, starting workers on cards.</span>
          </button>
        </li>
      )}
      {supervisorFirst(sessions).map((s) => {
        const status = statuses.get(s.id);
        return (
          <li key={s.id} className={[s.role === "supervisor" && "is-supervisor", status?.unseen && "is-unseen"].filter(Boolean).join(" ") || undefined}>
            <button {...rovingItem} data-session-id={s.id} type="button" onClick={() => onOpen(s.id)} onContextMenu={(e) => showSessionMenu(e, s, statuses, () => onOpen(s.id))}>
              {s.role === "supervisor" && (
                <span className="chat-session-role">
                  <Radar size={12} aria-hidden />
                  Supervisor
                </span>
              )}
              <span className="chat-session-title">
                {status?.unseen && <span className="chat-session-unseen" role="img" aria-label="Changed since you last looked" title="Changed since you last looked" />}
                {sessionTitle(s)}
              </span>
              <span className="chat-session-meta">
                <StatusBadge session={s} status={status} />
                {/* The supervisor's cost is only in its context meter's card. */}
                {s.role !== "supervisor" && s.costUsd > 0 && <span>${s.costUsd.toFixed(2)}</span>}
                <span>{timeAgo(s.updatedAt)}</span>
              </span>
            </button>
            {!!subagents[s.id]?.length && <SessionSubagents agents={subagents[s.id]!} onOpen={(agent) => onOpen(s.id, agent)} onMore={() => onOpen(s.id)} />}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * A session's run badge, from its status (or, until that arrives, its record). A session whose
 * process is live keeps working however long its turn has gone without a change.
 */
export function StatusBadge({ session, status }: { session: SessionRecord; status: AgentStatus | undefined }) {
  return (
    <RunBadge
      run={{ state: status?.state ?? session.state, sessionId: session.id, machine: "", person: "", updatedAt: status?.changedAt ?? session.updatedAt }}
      live={!!status?.live}
    />
  );
}

/** A session's subagents under it in the sessions list: the running ones first, then the latest. */
function SessionSubagents({ agents, onOpen, onMore }: { agents: Subagent[]; onOpen: (toolUseId: string) => void; onMore: () => void }) {
  const ordered = [...agents.filter((a) => a.status === "running"), ...agents.filter((a) => a.status !== "running").reverse()];
  const shown = ordered.slice(0, SUBAGENTS_LISTED);
  return (
    <ul className="chat-session-agents" aria-label="Subagents">
      {shown.map((a) => (
        <li key={a.toolUseId}>
          <button {...rovingItem} type="button" className="chat-session-agent" onClick={() => onOpen(a.toolUseId)} title={a.description}>
            <Bot size={11} aria-hidden />
            <span className="chat-session-agent-title">{a.description}</span>
            <SubagentStatusLabel status={a.status} />
          </button>
        </li>
      ))}
      {ordered.length > shown.length && (
        <li>
          <button {...rovingItem} type="button" className="chat-session-agent is-more" onClick={onMore}>
            {ordered.length - shown.length} more {ordered.length - shown.length === 1 ? "subagent" : "subagents"}
          </button>
        </li>
      )}
    </ul>
  );
}

/** Where a subagent's view goes back to: the subagent that spawned it, else the session. */
function backFrom(subagents: Subagents, toolUseId: string, session: string): { label: string; to: string | null } {
  const parent = subagents[toolUseId]?.parentToolUseId;
  const spawner = parent ? subagents[parent] : undefined;
  return spawner ? { label: spawner.description, to: spawner.toolUseId } : { label: session, to: null };
}

/** Shared by messages, including those nested in work groups and subagent threads. */
const ThreadContext = createContext<{
  chat: ChatState;
  running: boolean;
  openAgent: (toolUseId: string) => void;
  composer: RefObject<ComposerHandle | null> | null;
} | null>(null);

function SessionChat({
  project,
  session,
  initialAgent,
  defaults,
  onFork,
  onBack,
}: {
  project: DesktopProject;
  session: SessionRecord;
  /** A subagent to show at first instead of the session's own chat. */
  initialAgent?: string | null;
  /** What the session runs with when it picks nothing. */
  defaults: ModelChoice;
  onFork: (at?: string) => void;
  /** Back to the sessions list, e.g. on Escape in the chat. */
  onBack: () => void;
}) {
  const { chat, record, context, send } = useSession(session);
  const status = useAgentStatuses().get(session.id);
  useMarkSeen(session.id, status);
  const current = record ?? session;
  const [error, setError] = useState<string | null>(null);
  const busy = record?.state === "running" || record?.state === "needs-you";
  // Working on a turn now, from its status (see ipc/status.ts), else its record until that arrives.
  const running = (status?.state ?? current.state) === "running";
  // The subagent being looked at, in place of the session's own chat.
  const [agentView, setAgentView] = useState<string | null>(initialAgent ?? null);
  // Escape in the chat (not the composer) goes back one level: from a subagent to what spawned it,
  // else to the sessions list.
  const navigation = useRovingFocus("list", {
    initial: "last",
    onEscape: () => {
      if (!agentView) return onBack();
      setAgentView(backFrom(chat.subagents, agentView, "").to);
      // The focused row goes with the subagent's view; the log hands focus to the chat's last row.
      scroller.current?.focus();
    },
  });
  const scroller = navigation.ref;
  const [following, setFollowing] = useState(true);
  // What the agent waits on the user for, from its status; ones just answered hide until that catches up.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set());
  const waiting = waitingFor(status?.needs, answered);
  const question = waiting.find((w) => w.kind === "question");
  const composer = useRef<ComposerHandle>(null);
  const answerId = useId();
  const dismiss = (key: string) => setAnswered((keys) => new Set(keys).add(key));

  const latest = useCallback(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
    setFollowing(true);
  }, [scroller]);
  useLayoutEffect(latest, [latest, agentView]);
  // Follow output and changes to the available height (e.g. a growing draft),
  // but leave the reader in place when they scroll up or expand older work.
  useLayoutEffect(() => {
    if (following) latest();
  }, [chat.items, chat.threads, following, latest]);
  useLayoutEffect(() => {
    if (!following || !scroller.current) return;
    const observer = new ResizeObserver(latest);
    observer.observe(scroller.current);
    return () => observer.disconnect();
  }, [following, latest, scroller]);

  // Images the chat shows load from the project; relative paths start in the session's folder.
  const imageSource = useMemo(() => ({ projectId: project.id, base: current.cwd }), [project.id, current.cwd]);

  const open = async (path: string) => {
    const result = await kban.invoke("app:openPath", project.id, path);
    if (!result.ok) setError(result.error);
  };

  const controls = (
    <>
      <ModelPicker
        value={{ model: current.model, effort: current.effort }}
        inherited={defaults}
        provider={current.provider}
        onChange={(patch) => void kban.invoke("agents:setModel", session.id, patch)}
      />
      {current.role === "supervisor" ? (
        // The supervisor's cost is only in its context meter's card.
        <ContextMeter context={context} costUsd={current.costUsd} />
      ) : (
        <>
          <ContextMeter context={context} />
          {record && record.costUsd > 0 && <span className="chat-cost">${record.costUsd.toFixed(2)}</span>}
        </>
      )}
      <button type="button" className="chat-action" onClick={() => void open(".")} title="Open the repository" aria-label="Open the repository">
        <ExternalLink size={13} />
      </button>
      {busy && (
        <button type="button" className="chat-action chat-stop" title="Stop agent" aria-label="Stop agent" onClick={() => void kban.invoke("agents:interrupt", session.id)}>
          <CircleStop size={17} />
        </button>
      )}
    </>
  );

  return (
    <>
      <div className="chat-timeline">
        <div
          className="chat-log"
          tabIndex={-1}
          {...navigation}
          onScroll={(e) => {
            const el = e.currentTarget;
            setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
          }}
        >
          <ImageSource.Provider value={imageSource}>
            <ThreadContext.Provider value={{ chat, running, openAgent: setAgentView, composer: !agentView || question ? composer : null }}>
              {agentView ? (
                <SubagentView
                  toolUseId={agentView}
                  back={backFrom(chat.subagents, agentView, sessionTitle(current))}
                  onBack={setAgentView}
                  onOpen={open}
                />
              ) : (
                <ItemList items={chat.items} running={running} live={busy || running} folds onOpen={open} onFork={onFork} />
              )}
            </ThreadContext.Provider>
          </ImageSource.Provider>
          {(record?.state === "failed" || record?.state === "needs-you") && record.error && <p {...rovingItem} className="chat-failed">{record.error}</p>}
        </div>
        {!following && (
          <button type="button" className="chat-latest" onClick={latest} title="Jump to latest" aria-label="Jump to latest">
            <ArrowDown size={15} />
          </button>
        )}
      </div>
      {error && <p className="form-error chat-error">{error}</p>}
      <WaitingForYou
        items={waiting}
        answerId={answerId}
        onRespond={(approval, answer) => {
          dismiss(`approval:${approval.id}`);
          void kban.invoke("agents:respond", approval.id, answer.allow, answer.reason, answer.always);
        }}
        onAnswer={(approval, answers) => {
          dismiss(`approval:${approval.id}`);
          void kban.invoke("agents:answer", approval.id, answers);
        }}
        onFocusAnswer={() => composer.current?.focus()}
      />
      {/* A question is answered here even while a subagent is being looked at. */}
      {(!agentView || question) && (
        <Composer
          placeholder={composerPlaceholder(busy, waiting)}
          ref={composer}
          projectId={project.id}
          sessionId={session.id}
          items={chat.items}
          queued={busy && !question}
          controls={controls}
          describedBy={question ? answerId : undefined}
          onSend={async (text) => {
            setError(null);
            // Any message answers the question: the runtime takes it as the reply.
            const result = await send(text);
            if (!result.ok) setError(result.error);
            else {
              if (question) dismiss(question.key);
              latest();
            }
            return result.ok;
          }}
        />
      )}
      {agentView && !question && <div className="chat-controls">{controls}</div>}
    </>
  );
}

/**
 * A list of items, the session's or a subagent's; `running` while it works, to show its thinking as
 * working. Runs of tool calls show as one work row each; with `folds` (the session's own chat, while
 * `live` says whether its last turn may still be going), each finished turn's work folds away too.
 */
export function ItemList({
  items,
  running,
  live = running,
  folds = false,
  onOpen,
  onFork,
}: {
  items: ChatItem[];
  running: boolean;
  live?: boolean;
  folds?: boolean;
  onOpen: (path: string) => void;
  onFork: (at?: string) => void;
}) {
  const rows = folds ? turnRows(items, live) : chatRows(items);
  const active = activeThinking(items, running);
  return (
    <>
      <Rows rows={rows} active={active} running={running} onOpen={onOpen} onFork={onFork} />
      {running && !endShowsWorking(rows, active) && <Working />}
    </>
  );
}

/**
 * The agent is working and nothing at the end of the chat says so: it hasn't answered the user's
 * message yet, or it's between a reply and its next step, or one tool call is taking a while.
 */
function Working() {
  return (
    <div className="chat-working" role="status">
      <RunVisualizer />
      <span className="chat-working-label">Working</span>
    </div>
  );
}

function Rows({
  rows,
  active,
  running,
  onOpen,
  onFork,
}: {
  rows: ChatRow[];
  /** The thinking item the agent is in now. */
  active: string | null;
  running: boolean;
  onOpen: (path: string) => void;
  onFork: (at?: string) => void;
}) {
  return rows.map((row, i) => {
    switch (row.kind) {
      case "item":
        return <Item key={row.item.id} item={row.item} active={row.item.id === active} onOpen={onOpen} onFork={onFork} />;
      case "work":
        return (
          <WorkGroup key={row.id} items={row.items} live={running && i === rows.length - 1} active={active} onOpen={onOpen} onFork={onFork} />
        );
      case "fold":
        return <TurnFold key={row.id} row={row} onOpen={onOpen} onFork={onFork} />;
    }
  });
}

function Item({
  item,
  active = false,
  grouped = false,
  onOpen,
  onFork,
}: {
  item: ChatItem;
  /** A thinking item the agent is in now. */
  active?: boolean;
  /** In a run of work, where its output stays closed until asked for. */
  grouped?: boolean;
  onOpen: (path: string) => void;
  onFork: (at?: string) => void;
}) {
  switch (item.kind) {
    case "user":
      return <UserMessage item={item} />;
    case "text":
      return <ReplyMessage item={item} onFork={onFork} />;
    case "thinking":
      return (
        <details className={`chat-thinking${active ? " is-active" : ""}`} open={item.streaming}>
          <summary {...rovingItem}>
            {active && <RunVisualizer />}
            <span className="chat-thinking-label">Thinking</span>
          </summary>
          <p>{item.text}</p>
        </details>
      );
    case "tool":
      return isAgentTool(item.name) ? <SubagentCard item={item} onOpen={onOpen} onFork={onFork} /> : <ToolCard item={item} grouped={grouped} onOpen={onOpen} />;
    case "notice":
      return <p {...rovingItem} className="chat-notice">{item.text}</p>;
    case "result":
      return item.error ? <p {...rovingItem} className="chat-failed">{item.error}</p> : <hr className="chat-turn" />;
  }
}

function UserMessage({ item }: { item: Extract<ChatItem, { kind: "user" }> }) {
  const composer = useContext(ThreadContext)?.composer;
  return (
    <div className="chat-prompt">
      <div {...rovingItem} className={`chat-user${item.queued ? " is-queued" : ""}`}>
        <ExpandableText text={item.text} limit={640} />
        {item.queued && <span className="chat-queued">Queued</span>}
      </div>
      <Thumbnails paths={imageRefs(item.text)} />
      <div className="chat-actions">
        <CopyButton text={item.text} label="Copy prompt" />
        {composer && (
          <button className="chat-action" type="button" title="Reuse prompt" aria-label="Reuse prompt" onClick={() => composer.current?.append(item.text)}>
            <CopyPlus size={14} />
          </button>
        )}
      </div>
    </div>
  );
}

function ReplyMessage({ item, onFork }: { item: Extract<ChatItem, { kind: "text" }>; onFork: (at?: string) => void }) {
  const composer = useContext(ThreadContext)?.composer;
  const body = useRef<HTMLDivElement>(null);
  const quote = () => {
    const selection = window.getSelection();
    const selected = selection?.rangeCount && body.current?.contains(selection.getRangeAt(0).commonAncestorContainer) && selection.toString().trim();
    const source = selected || item.text;
    composer?.current?.append(source.replace(/^/gm, "> ") + "\n\n");
  };
  return (
    <div {...rovingItem} className="chat-text">
      <div ref={body}>
        <ChatMarkdown source={item.text} thumbnails={!item.streaming} />
      </div>
      {!item.streaming && (
        <div className="chat-actions">
          <CopyButton text={item.text} label="Copy response" />
          {composer && (
            <button type="button" className="chat-action" title="Quote selection or response" aria-label="Quote response"
              onMouseDown={(e) => e.preventDefault()} onClick={quote}>
              <Reply size={14} />
            </button>
          )}
          {item.uuid && (
            <button type="button" className="chat-action" onClick={() => onFork(item.uuid)} title="Fork the session from here" aria-label="Fork the session from here">
              <GitFork size={14} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const WORK_ICONS: Record<ReturnType<typeof workKind>, LucideIcon> = {
  command: Terminal,
  read: Eye,
  edit: SquarePen,
  search: Search,
  web: Globe,
  other: Wrench,
};

/** A run's icon: its one kind of work, or a hammer for a mix; a brain for only thinking. */
function workIcon(items: readonly ChatItem[]): LucideIcon {
  const kinds = new Set(items.flatMap((i) => (i.kind === "tool" ? [workKind(i.name)] : [])));
  if (!kinds.size) return Brain;
  return kinds.size === 1 ? WORK_ICONS[[...kinds][0]!] : Hammer;
}

/** "+12 −3", the lines an edit or a run of them changed. */
function DiffStat({ added, removed }: { added: number; removed: number }) {
  if (!added && !removed) return null;
  return (
    <span className="chat-diffstat" aria-label={`${added} lines added, ${removed} removed`}>
      {added > 0 && <span className="add">+{added}</span>}
      {removed > 0 && <span className="del">−{removed}</span>}
    </span>
  );
}

/**
 * The images a tool call read or made: the ones its result carries (a Read of an image), else
 * files it named, once it has finished with them.
 */
function toolImages(item: Extract<ChatItem, { kind: "tool" }>): { inline: InlineImage[]; paths: string[] } {
  const inline = item.result?.images ?? [];
  const paths = inline.length || !item.result || item.result.isError ? [] : toolImagePaths(item.name, item.input);
  return { inline, paths };
}

/** The images a list of items' tool calls read or made, to show while they're folded away. */
function imagesOf(items: readonly ChatItem[]) {
  const all = items.flatMap((i) => (i.kind === "tool" && !isAgentTool(i.name) ? [toolImages(i)] : []));
  return { inline: all.flatMap((i) => i.inline), paths: [...new Set(all.flatMap((i) => i.paths))] };
}

/**
 * A run of the agent's work under one line: "Ran 3 commands and read 2 files", with the lines it
 * changed and how many calls failed. Open while it's the work going on now (`live`), following its
 * newest call; closed once something follows it, unless the user opened it. A run with one tool
 * call shows that call on its own.
 */
function WorkGroup({
  items,
  live,
  active,
  onOpen,
  onFork,
}: {
  items: ChatItem[];
  live: boolean;
  active: string | null;
  onOpen: (path: string) => void;
  onFork: (at?: string) => void;
}) {
  const [toggled, setToggled] = useState<boolean | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const open = toggled ?? live;
  const tools = items.filter((i) => i.kind === "tool");
  // Follow the newest call while it's open, unless the user scrolled up in it.
  useEffect(() => {
    const el = list.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  }, [items, open]);
  if (tools.length < 2) return items.map((item) => <Item key={item.id} item={item} active={item.id === active} onOpen={onOpen} onFork={onFork} />);

  const totals = workTotals(items);
  const Icon = workIcon(items);
  const now = live ? tools.findLast((t) => !t.result) : undefined;
  const images = open ? null : imagesOf(items);
  return (
    <>
      <div className={`chat-work${live ? " is-live" : ""}${totals.failed ? " is-failed" : ""}`}>
        <button {...rovingItem} type="button" className="chat-work-head" aria-expanded={open} onClick={() => setToggled(!open)}>
          <ChevronRight size={12} className="chat-work-chevron" aria-hidden />
          <Icon size={12} className="chat-work-icon" aria-hidden />
          <span className="chat-work-summary">{workSummary(items)}</span>
          {now && <span className="chat-work-now">{toolLabel(now.name, now.input) || now.name}</span>}
          <DiffStat added={totals.added} removed={totals.removed} />
          {totals.failed > 0 && <span className="chat-work-failed">{totals.failed} failed</span>}
          {live && <RunVisualizer />}
        </button>
        {open && (
          <div
            className="chat-work-list"
            ref={list}
            onScroll={(e) => {
              const el = e.currentTarget;
              stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
            }}
          >
            {items.map((item) => (
              <Item key={item.id} item={item} active={item.id === active} grouped onOpen={onOpen} onFork={onFork} />
            ))}
          </div>
        )}
      </div>
      {images && <Thumbnails inline={images.inline} paths={images.paths} />}
    </>
  );
}

/**
 * A finished turn's work, folded under "Worked for 2m 13s" so the turn's answer is what shows. Open,
 * everything the agent did on the way, its runs of work grouped as usual.
 */
function TurnFold({ row, onOpen, onFork }: { row: Extract<ChatRow, { kind: "fold" }>; onOpen: (path: string) => void; onFork: (at?: string) => void }) {
  const [open, setOpen] = useState(false);
  const totals = workTotals(row.items);
  const images = open ? null : imagesOf(row.items);
  return (
    <>
      <div className={`chat-fold${open ? " is-open" : ""}`}>
        <button {...rovingItem} type="button" className="chat-fold-head" aria-expanded={open} onClick={() => setOpen(!open)}>
          <ChevronRight size={12} className="chat-work-chevron" aria-hidden />
          <span className="chat-fold-title">{row.durationMs ? `Worked for ${durationLabel(row.durationMs)}` : "Worked"}</span>
          <span className="chat-fold-summary">{workSummary(row.items)}</span>
          <DiffStat added={totals.added} removed={totals.removed} />
          {totals.failed > 0 && <span className="chat-work-failed">{totals.failed} failed</span>}
        </button>
        {open && (
          <div className="chat-fold-body">
            <Rows rows={row.rows} active={null} running={false} onOpen={onOpen} onFork={onFork} />
          </div>
        )}
      </div>
      {images && <Thumbnails inline={images.inline} paths={images.paths} />}
    </>
  );
}

function ToolCard({ item, grouped = false, onOpen }: { item: Extract<ChatItem, { kind: "tool" }>; grouped?: boolean; onOpen: (path: string) => void }) {
  const label = toolLabel(item.name, item.input);
  const path = toolPath(item.input);
  const pending = !item.result;
  const failed = item.result?.isError;
  const isEdit = item.name === "Edit" && typeof item.input.old_string === "string";
  // Output and diffs open on a click; only a command that failed on its own opens by itself.
  const openByDefault = !grouped && item.name === "Bash" && !!failed;
  const stat = failed ? null : diffStat(item.name, item.input);
  const Icon = WORK_ICONS[workKind(item.name)];
  // Images it read or made, outside the card so they show while it's closed.
  const { inline, paths: images } = toolImages(item);
  return (
    <>
      <details className={`chat-tool${failed ? " is-failed" : ""}${pending ? " is-pending" : ""}`} open={openByDefault}>
        <summary {...rovingItem}>
          <Icon size={12} className="chat-tool-icon" aria-hidden />
          <span className="chat-tool-name">{item.name}</span>
          <span className="chat-tool-label">{label}</span>
          {stat && <DiffStat {...stat} />}
          {path && (
            <button
              type="button"
              className="chat-tool-open"
              onClick={(e) => {
                e.preventDefault();
                onOpen(path);
              }}
              title="Open in editor"
            >
              <ExternalLink size={11} />
            </button>
          )}
        </summary>
        {isEdit ? (
          <pre className="chat-diff">
            {String(item.input.old_string)
              .split("\n")
              .map((line, i) => (
                <span key={`o${i}`} className="del">{`- ${line}\n`}</span>
              ))}
            {String(item.input.new_string ?? "")
              .split("\n")
              .map((line, i) => (
                <span key={`n${i}`} className="add">{`+ ${line}\n`}</span>
              ))}
          </pre>
        ) : item.name === "Write" && typeof item.input.content === "string" ? (
          <pre className="chat-output"><ExpandableText text={item.input.content} limit={4000} /></pre>
        ) : null}
        {item.result && item.result.text && !isEdit && <pre className="chat-output"><ExpandableText text={item.result.text} limit={4000} /></pre>}
      </details>
      <Thumbnails inline={inline} paths={images} />
    </>
  );
}

const STATUS_LABEL: Record<SubagentStatus, string> = { running: "Running", done: "Done", failed: "Failed", stopped: "Stopped" };

function SubagentStatusLabel({ status }: { status: SubagentStatus }) {
  return <span className={`chat-agent-status is-${status}`}>{STATUS_LABEL[status]}</span>;
}

/** What a subagent used, and what it's doing while it runs. */
function SubagentMeta({ agent }: { agent: Subagent }) {
  const parts = [usageLabel(agent.usage), agent.background ? "in the background" : "", agent.status === "running" ? (agent.progress ?? "") : ""].filter(Boolean);
  return parts.length ? <p className="chat-agent-meta">{parts.join(" · ")}</p> : null;
}

/**
 * A subagent the session spawned, in place of its Agent tool call: closed, its description and
 * status; open, everything it did and its report. Its own messages render only while it's open.
 */
function SubagentCard({ item, onOpen, onFork }: { item: Extract<ChatItem, { kind: "tool" }>; onOpen: (path: string) => void; onFork: (at?: string) => void }) {
  const thread = useContext(ThreadContext);
  const [open, setOpen] = useState(false);
  const agent = thread?.chat.subagents[item.id];
  if (!thread || !agent) return <ToolCard item={item} onOpen={onOpen} />;
  const items = thread.chat.threads[item.id] ?? [];
  return (
    <details className={`chat-tool chat-agent is-${agent.status}`} open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary {...rovingItem}>
        <Bot size={12} className="chat-agent-icon" aria-hidden />
        <span className="chat-tool-name">{agent.agentType ?? "Subagent"}</span>
        <span className="chat-agent-description">{agent.description}</span>
        <SubagentStatusLabel status={agent.status} />
        <button
          type="button"
          className="chat-tool-open"
          onClick={(e) => {
            e.preventDefault();
            thread.openAgent(item.id);
          }}
          title="Open the subagent"
          aria-label="Open the subagent"
        >
          <Maximize2 size={11} />
        </button>
      </summary>
      {open && (
        <>
          <SubagentMeta agent={agent} />
          <div className="chat-agent-thread">
            <ItemList items={items} running={thread.running && agent.status === "running"} onOpen={onOpen} onFork={onFork} />
            {!items.length && !(thread.running && agent.status === "running") && <p className="chat-agent-empty">No messages were saved.</p>}
          </div>
          {agent.report && (
            <div {...rovingItem} className="chat-text chat-agent-report">
              <ChatMarkdown source={agent.report} />
            </div>
          )}
        </>
      )}
    </details>
  );
}

/** One subagent's whole transcript, in the chat's place: what it was asked, what it did and its report. */
function SubagentView({
  toolUseId,
  back,
  onBack,
  onOpen,
}: {
  toolUseId: string;
  back: { label: string; to: string | null };
  onBack: (to: string | null) => void;
  onOpen: (path: string) => void;
}) {
  const thread = useContext(ThreadContext)!;
  const agent = thread.chat.subagents[toolUseId];
  const items = thread.chat.threads[toolUseId] ?? [];
  return (
    <>
      <div className="chat-agent-head">
        <button type="button" className="btn btn-ghost btn-sm chat-agent-back" onClick={() => onBack(back.to)} title={back.label}>
          <ChevronRight size={13} className="chat-back" />
          <span>{back.label}</span>
        </button>
        {agent && (
          <div className="chat-agent-title">
            <Bot size={13} aria-hidden />
            <strong>{agent.description}</strong>
            {agent.agentType && <span className="chat-tool-name">{agent.agentType}</span>}
            <SubagentStatusLabel status={agent.status} />
          </div>
        )}
        {agent && <SubagentMeta agent={agent} />}
      </div>
      {!agent ? (
        <p className="chat-agent-empty">Loading the subagent…</p>
      ) : (
        <>
          {agent.prompt && <div {...rovingItem} className="chat-user chat-agent-prompt">{agent.prompt}</div>}
          {/* A subagent's messages can't be forked from: it isn't a session of its own. */}
          <ItemList items={items} running={thread.running && agent.status === "running"} onOpen={onOpen} onFork={() => {}} />
          {!items.length && !(thread.running && agent.status === "running") && <p className="chat-agent-empty">No messages were saved.</p>}
          {agent.report && (
            <div {...rovingItem} className="chat-text chat-agent-report">
              <ChatMarkdown source={agent.report} />
            </div>
          )}
        </>
      )}
    </>
  );
}

/** Keep large prompts and tool results compact without discarding the rest of the text. */
function ExpandableText({ text, limit }: { text: string; limit: number }) {
  const [expanded, setExpanded] = useState(false);
  if (text.length <= limit) return text;
  return (
    <>
      {expanded ? text : text.slice(0, limit).trimEnd() + "…"}
      <button className="chat-expand" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "Show less" : "Show more"}
      </button>
    </>
  );
}
