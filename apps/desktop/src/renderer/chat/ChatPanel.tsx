import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, CircleStop, ExternalLink, GitFork, Plus, Radar, SendHorizontal, X } from "lucide-react";
import { Markdown } from "@kban/board-ui/Markdown";
import { RunBadge, timeAgo } from "@kban/board-ui/ui";
import type { Approval, DesktopProject, SessionRecord } from "../../ipc/contract";
import { NO_CHOICE, type ModelChoice } from "../../ipc/models";
import { kban } from "../bridge";
import { sessionTitle, supervisorFirst, toolLabel, toolPath, type ChatItem } from "./model";
import { ModelPicker, useModelDefaults } from "./ModelPicker";
import { UsageMeter } from "./UsageMeter";
import { useSession } from "./useSession";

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
  const [error, setError] = useState<string | null>(null);
  // The model and effort for the next new chat; forks keep their original's.
  const [choice, setChoice] = useState<ModelChoice>(NO_CHOICE);
  const defaults = useModelDefaults(project.id);

  const reload = useCallback(async () => {
    setSessions(await kban.invoke("agents:list", { projectId: project.id }));
  }, [project.id]);

  useEffect(() => {
    setSelected(null);
    void reload();
    return kban.on("agent:event", (event) => {
      if (event.type === "state" && event.session.projectId === project.id) {
        setSessions((list) =>
          list.some((s) => s.id === event.session.id)
            ? list.map((s) => (s.id === event.session.id ? event.session : s))
            : [event.session, ...list],
        );
      }
    });
  }, [project.id, reload]);

  useEffect(() => {
    if (!focus) return;
    setSelected(focus.id);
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
    setSelected(result.session.id);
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
          defaults={defaults}
          onFork={(at) => void start("", { from: session.id, at })}
        />
      ) : (
        <>
          <SessionList sessions={sessions} onOpen={setSelected} />
          <div className="chat-controls">
            <ModelPicker value={choice} inherited={defaults} onChange={(patch) => setChoice((c) => ({ ...c, ...patch }))} />
            <span className="chat-header-fill" />
            <UsageMeter context={null} />
          </div>
          <Composer placeholder={placeholder} busy={false} onSend={(text) => void start(text)} />
        </>
      )}
    </aside>
  );
}

function SessionList({ sessions, onOpen }: { sessions: SessionRecord[]; onOpen: (id: string) => void }) {
  if (!sessions.length) return <p className="chat-empty">No agent sessions yet. Start one below.</p>;
  return (
    <ul className="chat-sessions">
      {supervisorFirst(sessions).map((s) => (
        <li key={s.id} className={s.role === "supervisor" ? "is-supervisor" : undefined}>
          <button type="button" onClick={() => onOpen(s.id)}>
            {s.role === "supervisor" && (
              <span className="chat-session-role">
                <Radar size={12} aria-hidden />
                Supervisor
              </span>
            )}
            <span className="chat-session-title">{sessionTitle(s)}</span>
            <span className="chat-session-meta">
              <RunBadge run={{ state: s.state, sessionId: s.id, machine: "", person: "", updatedAt: s.updatedAt }} />
              {s.costUsd > 0 && <span>${s.costUsd.toFixed(2)}</span>}
              <span>{timeAgo(s.updatedAt)}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function SessionChat({
  project,
  session,
  defaults,
  onFork,
}: {
  project: DesktopProject;
  session: SessionRecord;
  /** What the session runs with when it picks nothing. */
  defaults: ModelChoice;
  onFork: (at?: string) => void;
}) {
  const { chat, record, approvals, context, send } = useSession(session);
  const current = record ?? session;
  const [error, setError] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const busy = record?.state === "running" || record?.state === "needs-you";

  // Follow new output, unless the user scrolled up to read.
  useEffect(() => {
    const el = scroller.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  }, [chat.items, approvals]);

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
        {chat.items.map((item) => (
          <Item key={item.id} item={item} onOpen={open} onFork={onFork} />
        ))}
        {approvals.map((a) => (
          <ApprovalCard key={a.id} approval={a} />
        ))}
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
        <UsageMeter context={context} />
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
      <Composer
        placeholder={busy ? "Queue a message for after this turn…" : "Reply…"}
        busy={busy}
        onSend={async (text) => {
          setError(null);
          const result = await send(text);
          if (!result.ok) setError(result.error);
        }}
      />
    </>
  );
}

function Item({ item, onOpen, onFork }: { item: ChatItem; onOpen: (path: string) => void; onFork: (at?: string) => void }) {
  switch (item.kind) {
    case "user":
      return (
        <div className={`chat-user${item.queued ? " is-queued" : ""}`}>
          {item.text}
          {item.queued && <span className="chat-queued">Queued</span>}
        </div>
      );
    case "text":
      return (
        <div className="chat-text">
          <Markdown source={item.text} />
          {item.uuid && (
            <button type="button" className="chat-fork" onClick={() => onFork(item.uuid)} title="Fork the session from here">
              <GitFork size={12} />
            </button>
          )}
        </div>
      );
    case "thinking":
      return (
        <details className="chat-thinking" open={item.streaming}>
          <summary>Thinking</summary>
          <p>{item.text}</p>
        </details>
      );
    case "tool":
      return <ToolCard item={item} onOpen={onOpen} />;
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
  return (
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
  );
}

const clip = (text: string, max = 4000) => (text.length > max ? `${text.slice(0, max)}\n… ${text.length - max} more characters` : text);

function ApprovalCard({ approval }: { approval: Approval }) {
  const [reason, setReason] = useState("");
  return (
    <div className="chat-approval" role="alertdialog" aria-label={`Allow ${approval.toolName}?`}>
      <strong>Allow {approval.toolName}?</strong>
      <pre className="chat-output">{approval.summary}</pre>
      <input className="chat-approval-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason, if you say no (optional)" />
      <div className="chat-approval-actions">
        <button type="button" className="btn btn-sm" onClick={() => void kban.invoke("agents:respond", approval.id, false, reason || undefined)}>
          Deny
        </button>
        <button type="button" className="btn btn-primary btn-sm" onClick={() => void kban.invoke("agents:respond", approval.id, true)}>
          Allow
        </button>
      </div>
    </div>
  );
}

function Composer({ placeholder, busy, onSend }: { placeholder: string; busy: boolean; onSend: (text: string) => void }) {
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
        value={text}
        placeholder={placeholder}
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
