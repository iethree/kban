import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type Ref } from "react";
import { Bot, ChevronRight, CircleStop, ExternalLink, GitFork, Maximize2, Plus, Radar, SendHorizontal, X } from "lucide-react";
import { Markdown } from "@kban/board-ui/Markdown";
import { RunBadge, RunVisualizer, timeAgo } from "@kban/board-ui/ui";
import type { AgentStatus, DesktopProject, SessionRecord } from "../../ipc/contract";
import { NO_CHOICE, type ModelChoice } from "../../ipc/models";
import { isAgentTool, trackSubagents, usageLabel, type Subagent, type Subagents, type SubagentStatus } from "../../ipc/subagents";
import { kban } from "../bridge";
import { showSessionMenu } from "./session-menu";
import { useAgentStatuses, useMarkSeen } from "../statuses";
import { ImageSource, Thumbnails } from "../images";
import {
  activeThinking,
  composerPlaceholder,
  imageRefs,
  sessionTitle,
  supervisorFirst,
  toolImagePaths,
  toolLabel,
  toolPath,
  waitingFor,
  withoutLocalImages,
  type ChatItem,
  type ChatState,
} from "./model";
import { ModelPicker, useModelDefaults } from "./ModelPicker";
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
}: {
  project: DesktopProject;
  /** A session to show, e.g. one just started from a card. A new object each time, so the same id can be shown again. */
  focus?: { id: string } | null;
  /** Without onClose the panel has no close button, e.g. the Director's. */
  onClose?: () => void;
  title?: string;
  placeholder?: string;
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
    });
    if (!result.ok) return setError(result.error);
    setSessions((list) => [result.session, ...list.filter((s) => s.id !== result.session.id)]);
    setAgentFocus(null);
    setSelected(result.session.id);
  };

  const openSession = (id: string, agent: string | null = null) => {
    setAgentFocus(agent);
    setSelected(id);
  };

  return (
    <aside className="chat" aria-label="Agent chat">
      <header className="chat-header">
        {session ? (
          <>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSelected(null)} title="All sessions" aria-label="All sessions">
              <ChevronRight size={14} className="chat-back" />
            </button>
            <strong className={`chat-header-title${session.role === "supervisor" ? " is-supervisor" : ""}`} title={sessionTitle(session)}>
              {session.role === "supervisor" && <Radar size={13} aria-label="Supervisor" />}
              <span>{sessionTitle(session)}</span>
            </strong>
          </>
        ) : (
          <strong>{title}</strong>
        )}
        <span className="chat-header-fill" />
        {session && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSelected(null)} title="New chat">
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
        />
      ) : (
        <>
          <SessionList sessions={sessions} subagents={subagents} onOpen={openSession} />
          <div className="chat-controls">
            <ModelPicker value={choice} inherited={defaults} onChange={(patch) => setChoice((c) => ({ ...c, ...patch }))} />
          </div>
          <Composer placeholder={placeholder} busy={false} onSend={(text) => void start(text)} />
        </>
      )}
    </aside>
  );
}

/** How many of the most recent sessions the sessions list shows subagents for. */
const SESSIONS_WITH_SUBAGENTS = 40;
/** How many of a session's subagents the sessions list shows under it; the session's chat has them all. */
const SUBAGENTS_LISTED = 4;

function SessionList({
  sessions,
  subagents,
  onOpen,
}: {
  sessions: SessionRecord[];
  subagents: Record<string, Subagent[]>;
  onOpen: (id: string, agent?: string | null) => void;
}) {
  const statuses = useAgentStatuses();
  if (!sessions.length) return <p className="chat-empty">No agent sessions yet. Start one below.</p>;
  return (
    <ul className="chat-sessions">
      {supervisorFirst(sessions).map((s) => {
        const status = statuses.get(s.id);
        return (
          <li key={s.id} className={[s.role === "supervisor" && "is-supervisor", status?.unseen && "is-unseen"].filter(Boolean).join(" ") || undefined}>
            <button type="button" onClick={() => onOpen(s.id)} onContextMenu={(e) => showSessionMenu(e, s, statuses, () => onOpen(s.id))}>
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
                {s.costUsd > 0 && <span>${s.costUsd.toFixed(2)}</span>}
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

/** A session's run badge, from its status (or, until that arrives, its record). */
export function StatusBadge({ session, status }: { session: SessionRecord; status: AgentStatus | undefined }) {
  return <RunBadge run={{ state: status?.state ?? session.state, sessionId: session.id, machine: "", person: "", updatedAt: status?.changedAt ?? session.updatedAt }} />;
}

/** A session's subagents under it in the sessions list: the running ones first, then the latest. */
function SessionSubagents({ agents, onOpen, onMore }: { agents: Subagent[]; onOpen: (toolUseId: string) => void; onMore: () => void }) {
  const ordered = [...agents.filter((a) => a.status === "running"), ...agents.filter((a) => a.status !== "running").reverse()];
  const shown = ordered.slice(0, SUBAGENTS_LISTED);
  return (
    <ul className="chat-session-agents" aria-label="Subagents">
      {shown.map((a) => (
        <li key={a.toolUseId}>
          <button type="button" className="chat-session-agent" onClick={() => onOpen(a.toolUseId)} title={a.description}>
            <Bot size={11} aria-hidden />
            <span className="chat-session-agent-title">{a.description}</span>
            <SubagentStatusLabel status={a.status} />
          </button>
        </li>
      ))}
      {ordered.length > shown.length && (
        <li>
          <button type="button" className="chat-session-agent is-more" onClick={onMore}>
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

/**
 * What the chat's items need to show a subagent: the session's chat, whether the session is running
 * (so a subagent's thinking can show as working), and a way to open one.
 */
const ThreadContext = createContext<{ chat: ChatState; running: boolean; openAgent: (toolUseId: string) => void } | null>(null);

function SessionChat({
  project,
  session,
  initialAgent,
  defaults,
  onFork,
}: {
  project: DesktopProject;
  session: SessionRecord;
  /** A subagent to show at first instead of the session's own chat. */
  initialAgent?: string | null;
  /** What the session runs with when it picks nothing. */
  defaults: ModelChoice;
  onFork: (at?: string) => void;
}) {
  const { chat, record, context, send } = useSession(session);
  const status = useAgentStatuses().get(session.id);
  useMarkSeen(session.id, status);
  const current = record ?? session;
  const [error, setError] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const busy = record?.state === "running" || record?.state === "needs-you";
  // Working on a turn now, from its status (see ipc/status.ts), else its record until that arrives.
  const running = (status?.state ?? current.state) === "running";
  // The subagent being looked at, in place of the session's own chat.
  const [agentView, setAgentView] = useState<string | null>(initialAgent ?? null);
  // What the agent waits on the user for, from its status; ones just answered hide until that catches up.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set());
  const waiting = waitingFor(status?.needs, answered);
  const question = waiting.find((w) => w.kind === "question");
  const answerInput = useRef<HTMLTextAreaElement>(null);
  const answerId = useId();
  const dismiss = (key: string) => setAnswered((keys) => new Set(keys).add(key));

  // Follow new output, unless the user scrolled up to read.
  useEffect(() => {
    const el = scroller.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  }, [chat.items, chat.threads, agentView]);

  const openAgent = useCallback((toolUseId: string) => {
    stuck.current = true;
    setAgentView(toolUseId);
  }, []);

  // Images the chat shows load from the project; relative paths start in the session's folder.
  const imageSource = useMemo(() => ({ projectId: project.id, base: current.cwd }), [project.id, current.cwd]);

  const open = async (path: string) => {
    const result = await kban.invoke("app:openPath", project.id, path);
    if (!result.ok) setError(result.error);
  };

  return (
    <>
      <div
        className="chat-log"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        <ImageSource.Provider value={imageSource}>
          <ThreadContext.Provider value={{ chat, running, openAgent }}>
            {agentView ? (
              <SubagentView
                toolUseId={agentView}
                back={backFrom(chat.subagents, agentView, sessionTitle(current))}
                onBack={setAgentView}
                onOpen={open}
              />
            ) : (
              <ItemList items={chat.items} running={running} onOpen={open} onFork={onFork} />
            )}
          </ThreadContext.Provider>
        </ImageSource.Provider>
        {(record?.state === "failed" || record?.state === "needs-you") && record.error && <p className="chat-failed">{record.error}</p>}
      </div>
      {error && <p className="form-error chat-error">{error}</p>}
      <div className="chat-controls">
        <ModelPicker
          value={{ model: current.model, effort: current.effort }}
          inherited={defaults}
          onChange={(patch) => void kban.invoke("agents:setModel", session.id, patch)}
        />
        <span className="chat-header-fill" />
        <ContextMeter context={context} />
        {record && record.costUsd > 0 && <span className="chat-cost">${record.costUsd.toFixed(2)}</span>}
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void open(".")} title="Open the repository">
          <ExternalLink size={13} />
        </button>
        {busy && (
          <button type="button" className="btn btn-sm" onClick={() => void kban.invoke("agents:interrupt", session.id)}>
            <CircleStop size={13} />
            Stop
          </button>
        )}
      </div>
      <WaitingForYou
        items={waiting}
        answerId={answerId}
        onRespond={(approval, answer) => {
          dismiss(`approval:${approval.id}`);
          void kban.invoke("agents:respond", approval.id, answer.allow, answer.reason, answer.always);
        }}
        onFocusAnswer={() => answerInput.current?.focus()}
      />
      {/* A question is answered here even while a subagent is being looked at. */}
      {(!agentView || question) && (
        <Composer
          placeholder={composerPlaceholder(busy, waiting)}
          busy={busy}
          inputRef={answerInput}
          describedBy={question ? answerId : undefined}
          onSend={async (text) => {
            setError(null);
            // Any message answers the question: the runtime takes it as the reply.
            if (question) dismiss(question.key);
            const result = await send(text);
            if (!result.ok) setError(result.error);
          }}
        />
      )}
    </>
  );
}

/** A list of items, the session's or a subagent's; `running` while it works, to show its thinking as working. */
function ItemList({
  items,
  running,
  onOpen,
  onFork,
}: {
  items: ChatItem[];
  running: boolean;
  onOpen: (path: string) => void;
  onFork: (at?: string) => void;
}) {
  const active = activeThinking(items, running);
  return items.map((item) => <Item key={item.id} item={item} active={item.id === active} onOpen={onOpen} onFork={onFork} />);
}

function Item({
  item,
  active = false,
  onOpen,
  onFork,
}: {
  item: ChatItem;
  /** A thinking item the agent is in now. */
  active?: boolean;
  onOpen: (path: string) => void;
  onFork: (at?: string) => void;
}) {
  switch (item.kind) {
    case "user":
      return (
        <>
          <div className={`chat-user${item.queued ? " is-queued" : ""}`}>
            {item.text}
            {item.queued && <span className="chat-queued">Queued</span>}
          </div>
          <Thumbnails paths={imageRefs(item.text)} />
        </>
      );
    case "text":
      return (
        <div className="chat-text">
          <Markdown source={withoutLocalImages(item.text)} />
          {/* Not while it streams: a path half written isn't one to load yet. */}
          {!item.streaming && <Thumbnails paths={imageRefs(item.text)} />}
          {item.uuid && (
            <button type="button" className="chat-fork" onClick={() => onFork(item.uuid)} title="Fork the session from here">
              <GitFork size={12} />
            </button>
          )}
        </div>
      );
    case "thinking":
      return (
        <details className={`chat-thinking${active ? " is-active" : ""}`} open={item.streaming}>
          <summary>
            {active && <RunVisualizer />}
            <span className="chat-thinking-label">Thinking</span>
          </summary>
          <p>{item.text}</p>
        </details>
      );
    case "tool":
      return isAgentTool(item.name) ? <SubagentCard item={item} onOpen={onOpen} onFork={onFork} /> : <ToolCard item={item} onOpen={onOpen} />;
    case "notice":
      return <p className="chat-notice">{item.text}</p>;
    case "result":
      return item.error ? <p className="chat-failed">{item.error}</p> : <hr className="chat-turn" />;
  }
}

function ToolCard({ item, onOpen }: { item: Extract<ChatItem, { kind: "tool" }>; onOpen: (path: string) => void }) {
  const label = toolLabel(item.name, item.input);
  const path = toolPath(item.input);
  const pending = !item.result;
  const failed = item.result?.isError;
  const isEdit = item.name === "Edit" && typeof item.input.old_string === "string";
  // Reads and searches are noise once done; edits and commands are what the user wants to see.
  const openByDefault = isEdit || item.name === "Write" || (item.name === "Bash" && !!failed);
  // Images it read or made, outside the card so they show while it's closed: the ones its result
  // carries (a Read of an image), else files it named, once it has finished with them.
  const inline = item.result?.images ?? [];
  const images = inline.length || !item.result || failed ? [] : toolImagePaths(item.name, item.input);
  return (
    <>
      <details className={`chat-tool${failed ? " is-failed" : ""}${pending ? " is-pending" : ""}`} open={openByDefault}>
        <summary>
          <span className="chat-tool-name">{item.name}</span>
          <span className="chat-tool-label">{label}</span>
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
          <pre className="chat-output">{clip(item.input.content)}</pre>
        ) : null}
        {item.result && item.result.text && !isEdit && <pre className="chat-output">{clip(item.result.text)}</pre>}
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
      <summary>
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
            {!items.length && <p className="chat-agent-empty">{agent.status === "running" ? "Working…" : "No messages were saved."}</p>}
          </div>
          {agent.report && (
            <div className="chat-text chat-agent-report">
              <Markdown source={agent.report} />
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
          {agent.prompt && <div className="chat-user chat-agent-prompt">{agent.prompt}</div>}
          {/* A subagent's messages can't be forked from: it isn't a session of its own. */}
          <ItemList items={items} running={thread.running && agent.status === "running"} onOpen={onOpen} onFork={() => {}} />
          {!items.length && <p className="chat-agent-empty">{agent.status === "running" ? "Working…" : "No messages were saved."}</p>}
          {agent.report && (
            <div className="chat-text chat-agent-report">
              <Markdown source={agent.report} />
            </div>
          )}
        </>
      )}
    </>
  );
}

const clip = (text: string, max = 4000) => (text.length > max ? `${text.slice(0, max)}\n… ${text.length - max} more characters` : text);

function Composer({
  placeholder,
  busy,
  onSend,
  inputRef,
  describedBy,
}: {
  placeholder: string;
  busy: boolean;
  onSend: (text: string) => void;
  inputRef?: Ref<HTMLTextAreaElement>;
  /** The id of what this composer answers, e.g. the agent's question. */
  describedBy?: string;
}) {
  const [text, setText] = useState("");
  const submit = () => {
    const value = text.trim();
    if (!value) return;
    onSend(value);
    setText("");
  };
  return (
    <form
      className="chat-composer"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <textarea
        ref={inputRef}
        value={text}
        placeholder={placeholder}
        aria-label={placeholder.replace(/…$/, "")}
        aria-describedby={describedBy}
        rows={3}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
      />
      <button type="submit" className="btn btn-primary btn-sm" disabled={!text.trim()} aria-label={busy ? "Queue message" : "Send"}>
        <SendHorizontal size={14} />
      </button>
    </form>
  );
}
