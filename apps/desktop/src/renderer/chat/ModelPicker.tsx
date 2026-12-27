import { useCallback, useEffect, useMemo, useState } from "react";
import { Brain, Sparkles } from "lucide-react";
import {
  availableModels,
  DEFAULT_PROVIDERS,
  EFFORT_LEVELS,
  effortLabel,
  modelLabel,
  MODELS,
  NO_CHOICE,
  normalizeEffort,
  pickerModels,
  PROVIDERS,
  providerOf,
  resolveChoice,
  type ModelChoice,
  type ModelOption,
  type Provider,
} from "../../ipc/models";
import { DIRECTOR_PROJECT_ID } from "../../ipc/contract";
import { kban } from "../bridge";

/**
 * A model and a reasoning effort, each either picked here or left to the level above (`inherited`,
 * what the agent gets without a pick here). Under the chat and in Settings. Models come from the
 * agent CLIs that are on, grouped by CLI; a session's picker (`provider`) lists only its CLI's.
 */
export function ModelPicker({
  value,
  inherited,
  inheritName = "Default",
  onChange,
  provider,
  className = "",
}: {
  value: ModelChoice;
  inherited: ModelChoice;
  /** What the level above is called, e.g. "Project default". */
  inheritName?: string;
  onChange: (patch: Partial<ModelChoice>) => void;
  /** Only this CLI's models, e.g. for a session, which keeps the CLI it started on. */
  provider?: Provider;
  className?: string;
}) {
  const offered = useModelOptions();
  const models = pickerModels(offered, value.model, provider);
  // What's inherited from above only applies if it's this CLI's model.
  const inheritedModel = inherited.model && (!provider || providerOf(inherited.model) === provider) ? inherited.model : null;
  const groups = PROVIDERS.map((p) => ({ ...p, models: models.filter((m) => m.provider === p.id) })).filter((g) => g.models.length);
  const option = (m: ModelOption) => (
    <option key={m.id} value={m.id}>
      {m.label}
    </option>
  );
  return (
    <span className={`model-picker ${className}`}>
      <label className="model-picker-field" title="Model">
        <Sparkles size={12} aria-hidden />
        <select value={value.model ?? ""} aria-label="Model" onChange={(e) => onChange({ model: e.target.value || null })}>
          <option value="">{inheritName}{inheritedModel ? ` · ${modelLabel(inheritedModel, offered)}` : ""}</option>
          {groups.length > 1
            ? groups.map((g) => (
                <optgroup key={g.id} label={g.label}>
                  {g.models.map(option)}
                </optgroup>
              ))
            : models.map(option)}
        </select>
      </label>
      <label className="model-picker-field" title="Reasoning effort">
        <Brain size={12} aria-hidden />
        <select value={value.effort ?? ""} aria-label="Reasoning effort" onChange={(e) => onChange({ effort: normalizeEffort(e.target.value) })}>
          <option value="">{inheritName}{inherited.effort ? ` · ${effortLabel(inherited.effort)}` : " effort"}</option>
          {EFFORT_LEVELS.map((l) => (
            <option key={l.id} value={l.id}>
              {l.label}
            </option>
          ))}
        </select>
      </label>
    </span>
  );
}

/** The models the agent CLIs that are on offer, kept up to date with Settings. */
export function useModelOptions(): ModelOption[] {
  const [options, setOptions] = useState<ModelOption[]>(() => availableModels(DEFAULT_PROVIDERS, []));
  useEffect(() => {
    let current = true;
    const load = async () => {
      const { app } = await kban.invoke("settings:get");
      if (current) setOptions(availableModels(app.providers ?? DEFAULT_PROVIDERS, app.codexModels ?? [], app.claudeModels?.length ? app.claudeModels : MODELS));
    };
    void load();
    const off = kban.on("settings:changed", () => void load());
    return () => {
      current = false;
      off();
    };
  }, []);
  return options;
}

/** A project's own model choice and the app's, kept up to date with Settings, and a setter for the project's. */
export function useProjectModel(projectId: string): { project: ModelChoice; app: ModelChoice; set: (patch: Partial<ModelChoice>) => void } {
  const [levels, setLevels] = useState<{ project: ModelChoice; app: ModelChoice }>({ project: NO_CHOICE, app: NO_CHOICE });
  const load = useCallback(async () => {
    const { app, projects, director } = await kban.invoke("settings:get");
    // The Director isn't a project: its settings come apart from the projects'.
    const settings = projectId === DIRECTOR_PROJECT_ID ? director : projects.find((p) => p.project.id === projectId)?.settings;
    setLevels({ project: settings ? { model: settings.model ?? null, effort: settings.effort ?? null } : NO_CHOICE, app: app.defaults ?? NO_CHOICE });
  }, [projectId]);
  useEffect(() => {
    void load();
    return kban.on("settings:changed", () => void load());
  }, [load]);
  const set = useCallback(
    (patch: Partial<ModelChoice>) => {
      // Shown at once; "settings:changed" brings the stored result.
      setLevels((l) => ({ ...l, project: { ...l.project, ...patch } }));
      void kban.invoke("settings:setProject", projectId, patch);
    },
    [projectId],
  );
  return { ...levels, set };
}

/** What a session in the project runs with when it picks nothing: the project's choice, else the app's. */
export function useModelDefaults(projectId: string): ModelChoice {
  const { project, app } = useProjectModel(projectId);
  return useMemo(() => resolveChoice(project, app), [project, app]);
}

/**
 * The project's default model and effort, in the header of its agents list: what its agents, the
 * supervisor and its workers use unless a chat picks something else. Unpicked, the app's default.
 */
export function ProjectModelPicker({ projectId }: { projectId: string }) {
  const { project, app, set } = useProjectModel(projectId);
  const who = projectId === DIRECTOR_PROJECT_ID ? "the Director's chats" : "this project's agents";
  return (
    <span className="project-model" title={`The default model and reasoning effort for ${who}, unless a chat picks something else`}>
      <ModelPicker value={project} inherited={app} inheritName="App default" onChange={set} />
    </span>
  );
}
