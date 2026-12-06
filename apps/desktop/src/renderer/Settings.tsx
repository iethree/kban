import { useCallback, useEffect, useState } from "react";
import { FolderGit2, KeyRound, TriangleAlert } from "lucide-react";
import type { AppSettingsView, DesktopProject, PermissionMode, ProjectSettings } from "../ipc/contract";
import { kban } from "./bridge";

type Loaded = { app: AppSettingsView; projects: { project: DesktopProject; settings: ProjectSettings }[] };

const MODES: { mode: PermissionMode; label: string; detail: string }[] = [
  { mode: "auto", label: "Auto", detail: "Claude Code's auto mode: agents work without asking, and risky actions are checked first." },
  { mode: "ask", label: "Ask every time", detail: "Agents ask you before every tool call." },
  { mode: "acceptEdits", label: "Accept edits", detail: "Agents edit files freely but ask before running commands." },
  { mode: "fullAuto", label: "Full auto", detail: "Agents never ask. They can run any command on this Mac." },
];

/** The settings window: sign-in for the whole app, and each project's limits and permissions. */
export function SettingsApp() {
  const [data, setData] = useState<Loaded | null>(null);
  const [section, setSection] = useState<string>("general");

  const load = useCallback(async () => setData(await kban.invoke("settings:get")), []);
  useEffect(() => {
    void load();
    const offSettings = kban.on("settings:changed", () => void load());
    const offProjects = kban.on("projects:changed", () => void load());
    return () => {
      offSettings();
      offProjects();
    };
  }, [load]);

  const current = data?.projects.find((p) => p.project.id === section);

  return (
    <div className="desk settings">
      <aside className="desk-sidebar" aria-label="Settings sections">
        <div className="desk-titlebar" />
        <nav className="desk-projects">
          <button
            type="button"
            className={`desk-project${section === "general" ? " is-active" : ""}`}
            onClick={() => setSection("general")}
          >
            <KeyRound size={15} strokeWidth={1.75} />
            <span>Sign-in</span>
          </button>
        </nav>
        <div className="desk-section">Projects</div>
        <nav className="desk-projects">
          {data?.projects.length === 0 && <p className="desk-sidebar-empty">No projects yet.</p>}
          {data?.projects.map(({ project }) => (
            <button
              key={project.id}
              type="button"
              className={`desk-project${section === project.id ? " is-active" : ""}`}
              onClick={() => setSection(project.id)}
            >
              <FolderGit2 size={15} strokeWidth={1.75} />
              <span>{project.title}</span>
            </button>
          ))}
        </nav>
      </aside>
      <main className="desk-main settings-main">
        <div className="desk-titlebar" />
        {data &&
          (current ? (
            <ProjectSettingsForm key={current.project.id} project={current.project} settings={current.settings} />
          ) : (
            <SignIn app={data.app} />
          ))}
      </main>
    </div>
  );
}

function SignIn({ app }: { app: AppSettingsView }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async (key: string | null) => {
    setBusy(true);
    setError(null);
    const result = await kban.invoke("settings:setApiKey", key);
    setBusy(false);
    if (!result.ok) return setError(result.error);
    setValue("");
  };

  return (
    <section className="settings-pane">
      <h1>Sign-in</h1>
      <p className="settings-intro">
        Agents use your own Anthropic API key, billed to your Anthropic Console account. The app keeps the key in your
        Keychain and never shows it again.
      </p>
      {app.auth.kind === "apiKey" ? (
        <div className="settings-row">
          <div>
            <strong>API key</strong>
            <p className="settings-detail">
              <code>{app.auth.hint}</code>
            </p>
          </div>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void save(null)}>
            Remove
          </button>
        </div>
      ) : (
        <p className="settings-warning">
          <TriangleAlert size={14} /> No API key yet. Agents can't start until you add one.
        </p>
      )}
      <form
        className="settings-key-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) void save(value);
        }}
      >
        <label className="field">
          <span>{app.auth.kind === "apiKey" ? "Replace the key" : "Anthropic API key"}</span>
          <input
            type="password"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="sk-ant-…"
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <button type="submit" className="btn btn-primary" disabled={busy || !value.trim()}>
          {busy ? "Checking…" : "Save Key"}
        </button>
      </form>
      {error && <p className="form-error">{error}</p>}
      <p className="settings-detail">
        Create a key at <a href="https://console.anthropic.com/settings/keys">console.anthropic.com</a>.
      </p>
    </section>
  );
}

function ProjectSettingsForm({ project, settings: initial }: { project: DesktopProject; settings: ProjectSettings }) {
  const [settings, setSettings] = useState(initial);
  useEffect(() => setSettings(initial), [initial]);

  const update = async (patch: Partial<ProjectSettings>) => {
    setSettings((s) => ({ ...s, ...patch }));
    setSettings(await kban.invoke("settings:setProject", project.id, patch));
  };

  return (
    <section className="settings-pane">
      <h1>{project.title}</h1>
      <p className="settings-intro">{project.repoPath}</p>

      <h2>Permissions</h2>
      <div className="settings-modes" role="radiogroup" aria-label="Permission mode">
        {MODES.map(({ mode, label, detail }) => (
          <label key={mode} className={`settings-mode${settings.permissionMode === mode ? " is-active" : ""}`}>
            <input
              type="radio"
              name="permission-mode"
              checked={settings.permissionMode === mode}
              onChange={() => void update({ permissionMode: mode })}
            />
            <span>
              <strong>{label}</strong>
              <span className="settings-detail">{detail}</span>
            </span>
          </label>
        ))}
      </div>
      {(settings.permissionMode === "auto" || settings.permissionMode === "fullAuto") && (
        <p className="settings-warning">
          <TriangleAlert size={14} /> A single agent works in your checkout of {project.repoPath}, so it can change your
          working files without asking. Agents running at the same time each get their own worktree.
        </p>
      )}

      <h2>Limits</h2>
      <NumberRow
        label="Agents at once"
        detail="How many cards the supervisor works on at the same time."
        value={settings.maxWorkers}
        min={1}
        max={20}
        step={1}
        onCommit={(maxWorkers) => void update({ maxWorkers: maxWorkers ?? 5 })}
      />
      <NumberRow
        label="Spending per session"
        detail="Stops an agent when its session costs more than this, in US dollars. Empty for no limit."
        value={settings.sessionBudgetUsd}
        min={0}
        step={0.5}
        prefix="$"
        onCommit={(sessionBudgetUsd) => void update({ sessionBudgetUsd })}
      />
      <NumberRow
        label="Spending per day"
        detail="Pauses the project's agents for the rest of the day once they've spent this much. Empty for no limit."
        value={settings.dailyBudgetUsd}
        min={0}
        step={1}
        prefix="$"
        onCommit={(dailyBudgetUsd) => void update({ dailyBudgetUsd })}
      />

      <h2>Landing</h2>
      <label className="settings-row settings-check">
        <span>
          <strong>Push after landing</strong>
          <span className="settings-detail">Push the branch after each card's commit lands. Off: commits stay local.</span>
        </span>
        <input type="checkbox" checked={settings.pushAfterLanding} onChange={(e) => void update({ pushAfterLanding: e.target.checked })} />
      </label>
      <TextRow
        label="Test command"
        detail="Runs in an agent's worktree before its commit lands, e.g. bun test. Empty: rely on the agent's own test run."
        value={settings.testCommand}
        placeholder="bun test"
        onCommit={(testCommand) => void update({ testCommand })}
      />
    </section>
  );
}

/** A text field that saves when it loses focus or on Return. */
function TextRow({
  label,
  detail,
  value,
  placeholder,
  onCommit,
}: {
  label: string;
  detail: string;
  value: string;
  placeholder?: string;
  onCommit: (value: string) => void;
}) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <label className="settings-row settings-text-row">
      <span>
        <strong>{label}</strong>
        <span className="settings-detail">{detail}</span>
      </span>
      <input
        value={text}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => text.trim() !== value && onCommit(text.trim())}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
      />
    </label>
  );
}

/** A number field that saves when it loses focus or on Return. Empty means null. */
function NumberRow({
  label,
  detail,
  value,
  min,
  max,
  step,
  prefix,
  onCommit,
}: {
  label: string;
  detail: string;
  value: number | null;
  min: number;
  max?: number;
  step: number;
  prefix?: string;
  onCommit: (value: number | null) => void;
}) {
  const [text, setText] = useState(value === null ? "" : String(value));
  useEffect(() => setText(value === null ? "" : String(value)), [value]);
  const commit = () => {
    const parsed = text.trim() === "" ? null : Number(text);
    if (parsed !== null && !Number.isFinite(parsed)) return setText(value === null ? "" : String(value));
    if (parsed !== value) onCommit(parsed);
  };
  return (
    <label className="settings-row">
      <span>
        <strong>{label}</strong>
        <span className="settings-detail">{detail}</span>
      </span>
      <span className="settings-number">
        {prefix && <span>{prefix}</span>}
        <input
          type="number"
          inputMode="decimal"
          value={text}
          min={min}
          max={max}
          step={step}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
        />
      </span>
    </label>
  );
}
