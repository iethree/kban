import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Bell, Compass, FolderGit2, GitBranch, Palette, SquareTerminal, TriangleAlert, UserRound } from "lucide-react";
import { PROJECT_COLORS, faviconUrl } from "@kban/shared/colors";
import { DIRECTOR_PROJECT_ID, type AppSettingsView, type DesktopProject, type NotificationSettings, type PermissionMode, type ProjectSettings } from "../ipc/contract";
import { NO_CHOICE, type ModelChoice, type Provider } from "../ipc/models";
import { kban } from "./bridge";
import { ModelPicker } from "./chat/ModelPicker";
import { WorktreesList } from "./WorktreesPane";

type Loaded = { app: AppSettingsView; projects: { project: DesktopProject; settings: ProjectSettings }[]; director: ProjectSettings };

const MODES: { mode: PermissionMode; label: string; detail: string }[] = [
  { mode: "auto", label: "Auto", detail: "Claude Code's auto mode: agents work without asking, and risky actions are checked first. Codex agents work in their sandbox and ask before leaving it." },
  { mode: "ask", label: "Ask every time", detail: "Agents ask you before every tool call." },
  { mode: "acceptEdits", label: "Accept edits", detail: "Agents edit files freely but ask before running commands." },
  { mode: "fullAuto", label: "Full auto", detail: "Agents never ask. They can run any command on this Mac." },
];

/** The settings window: the agent CLIs (Claude Code, Codex) agents run, and each project's limits and permissions. */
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
            <SquareTerminal size={15} strokeWidth={1.75} />
            <span>Agents</span>
          </button>
          <button
            type="button"
            className={`desk-project${section === "you" ? " is-active" : ""}`}
            onClick={() => setSection("you")}
          >
            <UserRound size={15} strokeWidth={1.75} />
            <span>You</span>
          </button>
          <button
            type="button"
            className={`desk-project${section === "appearance" ? " is-active" : ""}`}
            onClick={() => setSection("appearance")}
          >
            <Palette size={15} strokeWidth={1.75} />
            <span>Appearance</span>
          </button>
          <button
            type="button"
            className={`desk-project${section === "notifications" ? " is-active" : ""}`}
            onClick={() => setSection("notifications")}
          >
            <Bell size={15} strokeWidth={1.75} />
            <span>Notifications</span>
          </button>
          <button
            type="button"
            className={`desk-project${section === DIRECTOR_PROJECT_ID ? " is-active" : ""}`}
            onClick={() => setSection(DIRECTOR_PROJECT_ID)}
          >
            <Compass size={15} strokeWidth={1.75} />
            <span>Director</span>
          </button>
          <button
            type="button"
            className={`desk-project${section === "worktrees" ? " is-active" : ""}`}
            onClick={() => setSection("worktrees")}
          >
            <GitBranch size={15} strokeWidth={1.75} />
            <span>Worktrees</span>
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
            <ProjectSettingsForm key={current.project.id} project={current.project} settings={current.settings} appDefaults={data.app.defaults} />
          ) : section === DIRECTOR_PROJECT_ID ? (
            <DirectorSettingsForm settings={data.director} appDefaults={data.app.defaults} />
          ) : section === "worktrees" ? (
            <section className="settings-pane">
              <h1>Worktrees</h1>
              <p className="settings-intro">Every project's worktrees and branches that agents worked in.</p>
              <WorktreesList projectId={null} />
            </section>
          ) : section === "you" ? (
            <YouSettings userName={data.app.userName} />
          ) : section === "appearance" ? (
            <Appearance iconColor={data.app.iconColor} />
          ) : section === "notifications" ? (
            <NotificationsSettings notifications={data.app.notifications} />
          ) : (
            <SignIn app={data.app} />
          ))}
      </main>
    </div>
  );
}

function SignIn({ app }: { app: AppSettingsView }) {
  const [busy, setBusy] = useState(false);
  const recheck = async () => {
    setBusy(true);
    try {
      await kban.invoke("settings:checkClaude");
    } finally {
      setBusy(false);
    }
  };
  const setOn = (provider: Provider, on: boolean) => void kban.invoke("settings:setProviders", { [provider]: on });
  const checkAgain = (
    <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void recheck()}>
      {busy ? "Checking…" : "Check Again"}
    </button>
  );

  return (
    <section className="settings-pane">
      <h1>Agents</h1>
      <p className="settings-intro">
        Agents run the Claude Code and Codex CLIs installed on this Mac, so they use the accounts those are signed in
        with. The app keeps no credentials of its own. Turn either off to hide its models and stop new agents using it.
      </p>

      <h2>Claude Code</h2>
      <CliRow
        name="Claude Code"
        cli={app.claude}
        on={app.providers.claude}
        onToggle={(on) => setOn("claude", on)}
        action={checkAgain}
        missing={
          <>
            Install it from <a href="https://claude.com/claude-code">claude.com/claude-code</a>, then run <code>claude</code> in a terminal to sign
            in.
          </>
        }
      />
      <p className="settings-detail">
        {app.claude && app.providers.claude && app.claudeModels?.length ? `${app.claudeModels.length} models: ${app.claudeModels.map((m) => m.label).join(", ")}. ` : ""}
        To change the account, run <code>claude</code> in a terminal and use <code>/login</code>.
      </p>

      <h2>Codex</h2>
      <CliRow
        name="Codex"
        cli={app.codex}
        on={app.providers.codex}
        onToggle={(on) => setOn("codex", on)}
        action={checkAgain}
        missing={
          <>
            Install it with <code>npm install -g @openai/codex</code> (or <code>brew install codex</code>), then run <code>codex</code> in a
            terminal to sign in.
          </>
        }
      />
      {app.codex && app.providers.codex && (
        <p className="settings-detail">
          {app.codexModels.length ? `${app.codexModels.length} models: ${app.codexModels.map((m) => m.label).join(", ")}.` : "Reading Codex's models…"} Codex
          agents work in Codex's sandbox: they may write in their folder and use the network, and ask before anything else. Codex doesn't report
          what a turn costs, so spending limits don't count Codex agents.
        </p>
      )}

      <h2>Model</h2>
      <ModelRow
        detail="What agents use unless their project or chat picks something else. Default leaves it to Claude Code's own settings (or Codex's, with only Codex on)."
        value={app.defaults}
        inherited={NO_CHOICE}
        inheritName="CLI default"
        onChange={(patch) => void kban.invoke("settings:setDefaults", patch)}
      />
    </section>
  );
}

/** One agent CLI: whether it's installed, where, and a switch to turn it on or off. */
function CliRow({
  name,
  cli,
  on,
  onToggle,
  action,
  missing,
}: {
  name: string;
  cli: { path: string; version: string } | null;
  on: boolean;
  onToggle: (on: boolean) => void;
  action: ReactNode;
  missing: ReactNode;
}) {
  return (
    <>
      <label className="settings-row settings-check">
        <span>
          <strong>{cli ? `${name} ${cli.version}` : name}</strong>
          <span className="settings-detail">{cli ? <code>{cli.path}</code> : `${name} isn't installed.`}</span>
        </span>
        <input type="checkbox" aria-label={`Use ${name}`} checked={on} onChange={(e) => onToggle(e.target.checked)} />
      </label>
      {cli ? (
        <div className="settings-row">
          <span className="settings-detail">{on ? `Agents can use ${name}'s models.` : `${name} is off: its models aren't offered.`}</span>
          {action}
        </div>
      ) : (
        <>
          {on && (
            <p className="settings-warning">
              <TriangleAlert size={14} /> Agents can't use {name} until it's installed.
            </p>
          )}
          <p className="settings-detail">{missing}</p>
          {action}
        </>
      )}
    </>
  );
}

function YouSettings({ userName }: { userName: string }) {
  return (
    <section className="settings-pane">
      <h1>You</h1>
      <TextRow
        label="Your name"
        detail="Signs the comments you write on cards, in every project. It's only a display name: nothing checks it, and anyone who can comment on a board can type any name."
        value={userName}
        placeholder="Your name"
        onCommit={(name) => void kban.invoke("settings:setUserName", name)}
      />
    </section>
  );
}

const NOTIFICATION_TRIGGERS: { key: keyof NotificationSettings; label: string; detail: string }[] = [
  { key: "question", label: "An agent needs you", detail: "It asked a question, wants to use a tool, or stopped at a limit." },
  { key: "cardStarted", label: "A card starts", detail: "A card moves into the in-progress column." },
  { key: "cardFinished", label: "A card finishes", detail: "A card moves into the done column." },
  { key: "allFinished", label: "All cards finish", detail: "The last card in to-do or in progress moves to done. It lists the cards finished, in place of \"A card finishes\"." },
];

export function NotificationsSettings({ notifications }: { notifications: NotificationSettings }) {
  const [value, setValue] = useState(notifications);
  useEffect(() => setValue(notifications), [notifications]);
  const toggle = async (key: keyof NotificationSettings, on: boolean) => {
    setValue((v) => ({ ...v, [key]: on }));
    setValue(await kban.invoke("settings:setNotifications", { [key]: on }));
  };

  return (
    <section className="settings-pane">
      <h1>Notifications</h1>
      <p className="settings-intro">
        macOS notifications, while you're not using kban. Each one names the project and the card or cards it's about; click one to
        open it.
      </p>
      {NOTIFICATION_TRIGGERS.map((t) => (
        <label key={t.key} className="settings-row settings-check">
          <span>
            <strong>{t.label}</strong>
            <span className="settings-detail">{t.detail}</span>
          </span>
          <input type="checkbox" aria-label={t.label} checked={value[t.key]} onChange={(e) => void toggle(t.key, e.target.checked)} />
        </label>
      ))}
    </section>
  );
}

/** The app's ink, last of the project colours; picking it puts back the default icon. */
const INK: string = PROJECT_COLORS[PROJECT_COLORS.length - 1]!;

function Appearance({ iconColor }: { iconColor: string | null }) {
  const [color, setColor] = useState(iconColor);
  useEffect(() => setColor(iconColor), [iconColor]);
  const pick = async (next: string) => {
    const value = next === INK ? null : next;
    setColor(value);
    setColor(await kban.invoke("settings:setIconColor", value));
  };

  return (
    <section className="settings-pane">
      <h1>Appearance</h1>
      <h2>Dock icon</h2>
      <div className="settings-row settings-icon-row">
        <span>
          <strong>Icon colour</strong>
          <span className="settings-detail">
            Colours the app's icon in the Dock, like a board's favicon on the web. macOS shows the usual icon while the
            app isn't running.
          </span>
        </span>
        <img className="settings-icon-preview" src={faviconUrl(color ?? INK)} alt="" width={40} height={40} />
      </div>
      <div className="settings-swatches" role="radiogroup" aria-label="Dock icon colour">
        {PROJECT_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={c === (color ?? INK)}
            aria-label={c === INK ? `${c} (default)` : c}
            title={c === INK ? "Default" : c}
            className="swatch"
            style={{ background: c }}
            onClick={() => void pick(c)}
          />
        ))}
      </div>
    </section>
  );
}

/** The Director's model and spending limits. It has no file or shell tools, so no permissions or landing. */
function DirectorSettingsForm({ settings: initial, appDefaults }: { settings: ProjectSettings; appDefaults: ModelChoice }) {
  const [settings, setSettings] = useState(initial);
  useEffect(() => setSettings(initial), [initial]);

  const update = async (patch: Partial<ProjectSettings>) => {
    setSettings((s) => ({ ...s, ...patch }));
    setSettings(await kban.invoke("settings:setProject", DIRECTOR_PROJECT_ID, patch));
  };

  return (
    <section className="settings-pane">
      <h1>Director</h1>
      <p className="settings-intro">The chat across all your projects. It talks to supervisors and files cards, but never touches a repository.</p>

      <h2>Model</h2>
      <ModelRow
        detail="What the Director uses, unless a chat picks something else."
        value={{ model: settings.model, effort: settings.effort }}
        inherited={appDefaults}
        inheritName="App default"
        onChange={(patch) => void update(patch)}
      />

      <h2>Limits</h2>
      <NumberRow
        label="Spending per session"
        detail="Stops a Director chat when it costs more than this, in US dollars. Empty for no limit."
        value={settings.sessionBudgetUsd}
        min={0}
        step={0.5}
        prefix="$"
        onCommit={(sessionBudgetUsd) => void update({ sessionBudgetUsd })}
      />
      <NumberRow
        label="Spending per day"
        detail="Stops the Director for the rest of the day once its chats have spent this much. Empty for no limit."
        value={settings.dailyBudgetUsd}
        min={0}
        step={1}
        prefix="$"
        onCommit={(dailyBudgetUsd) => void update({ dailyBudgetUsd })}
      />
    </section>
  );
}

function ProjectSettingsForm({
  project,
  settings: initial,
  appDefaults,
}: {
  project: DesktopProject;
  settings: ProjectSettings;
  appDefaults: ModelChoice;
}) {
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
          <TriangleAlert size={14} /> Each agent works in its own worktree of {project.repoPath}, but in this mode it runs
          commands without asking, and a command can reach files outside its worktree.
        </p>
      )}

      <h2>Model</h2>
      <ModelRow
        detail="What this project's agents, the supervisor and its workers use, unless a chat picks something else. Running agents switch when they next start."
        value={{ model: settings.model, effort: settings.effort }}
        inherited={appDefaults}
        inheritName="App default"
        onChange={(patch) => void update(patch)}
      />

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
      <NumberRow
        label="Supervisor compacts at"
        detail="Summarises the supervisor's conversation when its context reaches this many thousand tokens, so it stays quick and cheap. 100 to 1000; empty leaves it to Claude Code."
        value={settings.supervisorCompactTokens === null ? null : settings.supervisorCompactTokens / 1000}
        min={100}
        max={1000}
        step={50}
        suffix="k tokens"
        onCommit={(k) => void update({ supervisorCompactTokens: k === null ? null : k * 1000 })}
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

      <h2>Worktrees</h2>
      <WorktreesList projectId={project.id} />
    </section>
  );
}

/** A model and an effort, each picked or left to the level above. */
function ModelRow({
  detail,
  value,
  inherited,
  inheritName,
  onChange,
}: {
  detail: string;
  value: ModelChoice;
  inherited: ModelChoice;
  inheritName: string;
  onChange: (patch: Partial<ModelChoice>) => void;
}) {
  return (
    <div className="settings-row settings-model-row">
      <span>
        <strong>Model and reasoning effort</strong>
        <span className="settings-detail">{detail}</span>
      </span>
      <ModelPicker className="settings-model" value={value} inherited={inherited} inheritName={inheritName} onChange={onChange} />
    </div>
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
  suffix,
  onCommit,
}: {
  label: string;
  detail: string;
  value: number | null;
  min: number;
  max?: number;
  step: number;
  prefix?: string;
  suffix?: string;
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
        {suffix && <span>{suffix}</span>}
      </span>
    </label>
  );
}
