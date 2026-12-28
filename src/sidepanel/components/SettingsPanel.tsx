import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronRight,
  Download,
  LoaderCircle,
  RefreshCw,
  Save,
  SlidersHorizontal,
  Trash2,
  Upload,
  UserCog,
  Wifi,
  Zap,
} from "lucide-react";
import { ChatSuggestions } from "./ChatPanel";
import { ConfirmButton } from "./ConfirmButton";
import {
  DEFAULT_SETTINGS,
  hasRequiredCredentials,
  isProviderKeyOptional,
  JEV_MODEL,
  MAX_PARALLEL_TABS,
  MAX_REQUEST_TIMEOUT_SECONDS,
  MIN_PARALLEL_TABS,
  MIN_REQUEST_TIMEOUT_SECONDS,
  PROVIDER_DEFAULT_BASE_URLS,
  PROVIDER_DEFAULT_MODELS,
} from "../../shared/defaults";
import { fetchProviderModels } from "../providerModels";
import {
  applyConfigurationProfile,
  deleteConfigurationProfile,
  importConfigurationProfiles,
  loadConfigurationProfiles,
  saveConfigurationProfile,
  saveSettings,
  serializeConfigurationProfiles,
  updateConfigurationProfile,
} from "../../shared/storage";
import type {
  AgentSettings,
  AiConfigurationProfile,
  JevSettings,
  Provider,
} from "../../shared/types";

const API_KEY_PAGES: Partial<Record<Provider, { name: string; url: string }>> = {
  openai: { name: "OpenAI", url: "https://platform.openai.com/api-keys" },
  anthropic: { name: "Anthropic", url: "https://console.anthropic.com/settings/keys" },
  gemini: { name: "Google AI Studio", url: "https://aistudio.google.com/apikey" },
  groq: { name: "Groq", url: "https://console.groq.com/keys" },
};

const SPEED_PRESETS = [
  { label: "Careful", maxSteps: 80, maxActionsPerResponse: 3, observationTokenLimit: 8000, disableThinking: false },
  { label: "Balanced", maxSteps: 60, maxActionsPerResponse: 10, observationTokenLimit: 4000, disableThinking: false },
  { label: "Quick", maxSteps: 40, maxActionsPerResponse: 10, observationTokenLimit: 2500, disableThinking: true },
];

interface SettingsPanelProps {
  setup?: boolean;
  settings: AgentSettings;
  onChange: (settings: AgentSettings) => void;
  onSave: () => Promise<void>;
  onTestConnection: (settings: AgentSettings, target?: "jev") => Promise<{ latencyMs: number }>;
}

export function SettingsPanel({
  setup = false,
  settings,
  onChange,
  onSave,
  onTestConnection,
}: SettingsPanelProps) {
  const [profileName, setProfileName] = useState("");
  const [profiles, setProfiles] = useState<AiConfigurationProfile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState("");
  const [profileNotice, setProfileNotice] = useState<string | undefined>();
  const [jevNotice, setJevNotice] = useState<string | undefined>();
  const [testingConnection, setTestingConnection] = useState(false);
  const [connectionFailed, setConnectionFailed] = useState(false);
  const advancedRef = useRef<HTMLDetailsElement>(null);
  const modelSectionRef = useRef<HTMLDetailsElement>(null);
  const [importingProfiles, setImportingProfiles] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelsNotice, setModelsNotice] = useState<string | undefined>();
  const [modelsRefreshKey, setModelsRefreshKey] = useState(0);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    void refreshProfiles();
  }, []);

  useEffect(() => {
    const baseUrl = settings.apiBaseUrl.trim();
    const apiKey = settings.apiKey.trim();
    const keyOptional = isProviderKeyOptional(settings);
    setAvailableModels([]);
    setModelsNotice(undefined);
    if (!baseUrl || (!apiKey && !keyOptional)) return;

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setLoadingModels(true);
      fetchProviderModels(baseUrl, apiKey, controller.signal, settings.provider)
        .then((models) => {
          setAvailableModels(models);
          if (models.length === 0) setModelsNotice("Provider returned no models; enter a model name.");
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setModelsNotice(`Could not load models: ${error instanceof Error ? error.message : String(error)} Enter a model name manually.`);
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoadingModels(false);
        });
    }, 600);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
      setLoadingModels(false);
    };
  }, [settings.apiBaseUrl, settings.apiKey, settings.provider, modelsRefreshKey]);

  const selectedProfile = useMemo(
    () => profiles.find((profile) => profile.id === selectedProfileId),
    [profiles, selectedProfileId],
  );
  const jevSelected = Boolean(settings.jev && settings.jev.mode !== "off");

  function updateProvider(provider: Provider) {
    setProfileNotice(undefined);
    const currentDefaultModel = PROVIDER_DEFAULT_MODELS[settings.provider];
    const shouldReplaceModel =
      !settings.model.trim() || settings.model === currentDefaultModel;

    onChange({
      ...settings,
      provider,
      apiBaseUrl:
        provider === "custom"
          ? settings.apiBaseUrl
          : PROVIDER_DEFAULT_BASE_URLS[provider],
      model:
        shouldReplaceModel && provider !== "custom"
          ? PROVIDER_DEFAULT_MODELS[provider]
          : settings.model,
    });
  }

  // Save updates the selected profile, so only a profile that clearly matches is preselected.
  function findActiveProfile(candidates: AiConfigurationProfile[]) {
    const sameConnection = candidates.filter((profile) =>
      (["provider", "apiBaseUrl", "apiKey"] as const).every((key) => profile[key] === settings[key]));
    return sameConnection.find((profile) => profile.model === settings.model) ||
      (sameConnection.length === 1 ? sameConnection[0] : undefined);
  }

  async function refreshProfiles() {
    const nextProfiles = await loadConfigurationProfiles();
    setProfiles(nextProfiles);
    setSelectedProfileId((current) =>
      current && nextProfiles.some((profile) => profile.id === current)
        ? current
        : findActiveProfile(nextProfiles)?.id || "",
    );
  }

  async function handleSaveProfile() {
    try {
      const nextProfiles = await saveConfigurationProfile(
        profileName,
        settings,
      );
      const saved = nextProfiles.find(
        (profile) =>
          profile.name.toLowerCase() === profileName.trim().toLowerCase(),
      );
      setProfiles(nextProfiles);
      setSelectedProfileId(saved?.id || nextProfiles[0]?.id || "");
      setProfileNotice(`Saved "${profileName.trim()}".`);
      setProfileName("");
    } catch (error) {
      setProfileNotice(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleSelectProfile(profileId: string) {
    setSelectedProfileId(profileId);
    if (!profileId) {
      setProfileNotice("Editing standalone settings.");
      return;
    }
    const profile = profiles.find((entry) => entry.id === profileId);
    if (!profile) return;

    const nextSettings = applyConfigurationProfile(settings, profile);
    onChange(nextSettings);
    await saveSettings(nextSettings);
    setProfileNotice(`Switched to "${profile.name}".`);
  }

  async function handleSaveSettings() {
    setSavingSettings(true);
    let settingsSaved = false;
    try {
      await onSave();
      settingsSaved = true;
      if (selectedProfile) {
        const nextProfiles = await updateConfigurationProfile(selectedProfile.id, settings);
        setProfiles(nextProfiles);
      }
      setProfileNotice(
        selectedProfile
          ? `Saved and updated "${selectedProfile.name}".`
          : "Settings saved.",
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setProfileNotice(
        settingsSaved
          ? `Settings saved, but updating "${selectedProfile?.name}" failed: ${message}`
          : message,
      );
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleTestConnection(target?: "jev", connect = false) {
    const showNotice = target === "jev" ? setJevNotice : setProfileNotice;
    setTestingConnection(true);
    setConnectionFailed(false);
    showNotice("Testing connection...");
    try {
      const result = await onTestConnection(settings, target);
      if (connect) await onSave();
      showNotice(`${target === "jev" ? "Jev connection" : "Connection"} successful (${result.latencyMs.toLocaleString()} ms).`);
    } catch (error) {
      setConnectionFailed(target !== "jev");
      showNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setTestingConnection(false);
    }
  }

  function handleExportProfiles() {
    try {
      const blob = new Blob([serializeConfigurationProfiles(profiles)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `byok-ai-profiles-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setProfileNotice(`Exported ${profiles.length} profile${profiles.length === 1 ? "" : "s"} with API keys.`);
    } catch (error) {
      setProfileNotice(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleImportProfiles(file?: File) {
    if (!file) {
      return;
    }

    setImportingProfiles(true);
    setProfileNotice("Importing profiles...");
    try {
      const imported = await importConfigurationProfiles(JSON.parse(await file.text()));
      setProfiles(imported.profiles);
      setSelectedProfileId(imported.importedIds[0] || imported.profiles[0]?.id || "");
      setProfileNotice(`Imported ${imported.importedIds.length} profile${imported.importedIds.length === 1 ? "" : "s"}.`);
    } catch (error) {
      setProfileNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setImportingProfiles(false);
    }
  }

  async function handleDeleteProfile() {
    if (!selectedProfile) {
      setProfileNotice("Choose a saved profile first.");
      return;
    }

    const nextProfiles = await deleteConfigurationProfile(selectedProfile.id);
    setProfiles(nextProfiles);
    setSelectedProfileId(nextProfiles[0]?.id || "");
    setProfileNotice(`Deleted "${selectedProfile.name}".`);
  }

  const canConnect = !testingConnection && hasRequiredCredentials(settings) && Boolean(settings.model.trim());
  const keyPage = settings.apiKey.trim() ? undefined : API_KEY_PAGES[settings.provider];
  const speed = SPEED_PRESETS.find((preset) =>
    settings.maxSteps === preset.maxSteps && settings.maxActionsPerResponse === preset.maxActionsPerResponse &&
    settings.observationTokenLimit === preset.observationTokenLimit && !!settings.disableThinking === preset.disableThinking);
  // Only opens the section, so it does not close while a key is being typed.
  const needsConnection = !setup && (connectionFailed || !hasRequiredCredentials(settings));
  useEffect(() => {
    if (!needsConnection) return;
    for (const section of [advancedRef.current, modelSectionRef.current]) {
      if (section) section.open = true;
    }
  }, [needsConnection]);
  const isCustomOrLocal =
    settings.provider === "custom" ||
    settings.provider === "ollama" ||
    settings.provider === "lmstudio";
  const jevModeLabel =
    settings.jev?.mode === "fast"
      ? "Fast"
      : settings.jev?.mode === "shadow"
        ? "Shadow"
        : "Off";

  // First-run setup shows these at the top. Later they are under Model and limits.
  const connectionFields = (
    <>
      <label>
        Provider
        <select
          value={settings.provider}
          onChange={(event) => updateProvider(event.target.value as Provider)}
        >
          <option value="openai">OpenAI</option>
          <option value="anthropic">Anthropic (Claude)</option>
          <option value="gemini">Google Gemini</option>
          <option value="groq">Groq</option>
          <option value="ollama">Ollama (Local)</option>
          <option value="lmstudio">LM Studio (Local)</option>
          <option value="custom">Custom OpenAI-compatible</option>
        </select>
      </label>

      {isCustomOrLocal || !setup ? (
        <label>
          {jevSelected ? "LLM API base URL" : "API base URL"}
          <input
            value={settings.apiBaseUrl}
            onChange={(event) =>
              onChange({ ...settings, apiBaseUrl: event.target.value })
            }
            placeholder={PROVIDER_DEFAULT_BASE_URLS[settings.provider] || "https://api.openai.com/v1"}
            spellCheck={false}
          />
        </label>
      ) : null}

      <label>
        {jevSelected ? "LLM API key" : "API key"}
        {isProviderKeyOptional(settings) ? " (optional)" : ""}
        <input
          value={settings.apiKey}
          onChange={(event) =>
            onChange({ ...settings, apiKey: event.target.value })
          }
          placeholder={
            settings.provider === "anthropic"
              ? "sk-ant-..."
              : settings.provider === "groq"
                ? "gsk_..."
                : isProviderKeyOptional(settings)
                  ? "Optional for localhost"
                  : "sk-..."
          }
          type="password"
          spellCheck={false}
          onKeyDown={(event) => {
            if (setup && canConnect && event.key === "Enter") void handleTestConnection(undefined, true);
          }}
        />
      </label>
      {keyPage ? (
        <p className="storage-note">
          No key yet? <a href={keyPage.url} target="_blank" rel="noreferrer">Get one from {keyPage.name}</a>
        </p>
      ) : null}
    </>
  );

  return (
    <section className="panel settings-panel" aria-label="Settings">
      {profiles.length > 0 ? (
        <div className="settings-profile-strip">
          <label className="profile-strip-label">
            <span>Profile</span>
            <select
              aria-label="Saved profiles"
              value={selectedProfileId}
              onChange={(event) => void handleSelectProfile(event.target.value)}
              disabled={savingSettings}
            >
              <option value="">Standalone (no profile)</option>
              {profiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name} · {profile.model}
                </option>
              ))}
            </select>
          </label>
        </div>
      ) : null}

      <div className="settings-card">
        <div className="field-grid">
          {setup ? connectionFields : null}

          <div className="model-field-row" hidden={setup && settings.provider !== "custom" && !!settings.model && !profileNotice}>
            <label className="model-field-label">
              {jevSelected ? "LLM model" : "Model"}
              {availableModels.length > 0 ? (
                <select
                  value={settings.model}
                  onChange={(event) =>
                    onChange({ ...settings, model: event.target.value })
                  }
                >
                  {settings.model && !availableModels.includes(settings.model) ? (
                    <option value={settings.model}>{settings.model}</option>
                  ) : null}
                  {!settings.model ? <option value="">Select a model</option> : null}
                  {availableModels.map((model) => (
                    <option key={model} value={model}>{model}</option>
                  ))}
                </select>
              ) : (
                <input
                  value={settings.model}
                  onChange={(event) =>
                    onChange({ ...settings, model: event.target.value })
                  }
                  placeholder={PROVIDER_DEFAULT_MODELS[settings.provider] || "gpt-4o-mini"}
                  spellCheck={false}
                />
              )}
            </label>
            <button
              type="button"
              className="secondary-button button-with-icon model-refresh-btn"
              disabled={loadingModels || !hasRequiredCredentials(settings)}
              title="Fetch available models from provider"
              aria-label="Fetch models"
              onClick={() => setModelsRefreshKey((key) => key + 1)}
            >
              {loadingModels ? <LoaderCircle className="spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
              <span>{loadingModels ? "..." : "Fetch"}</span>
            </button>
          </div>
          {modelsNotice ? <p className="storage-note" role="status">{modelsNotice}</p> : null}
        </div>

        <div className="settings-primary-actions">
          <button
            type="button"
            className={`${setup ? "primary-button" : "secondary-button"} button-with-icon`}
            disabled={!canConnect}
            onClick={() => void handleTestConnection(undefined, setup)}
          >
            {testingConnection ? <LoaderCircle className="spin" aria-hidden="true" /> : <Wifi aria-hidden="true" />}
            {testingConnection ? "Testing..." : setup ? "Test and connect" : "Test Connection"}
          </button>
          <button
            type="button"
            className="primary-button button-with-icon"
            hidden={setup}
            aria-label="Save Settings"
            title={selectedProfile ? `Save settings and update "${selectedProfile.name}"` : "Save settings"}
            disabled={savingSettings}
            onClick={() => void handleSaveSettings()}
          >
            {savingSettings ? <LoaderCircle className="spin" aria-hidden="true" /> : <Save aria-hidden="true" />}
            {savingSettings ? "Saving..." : "Save"}
          </button>
        </div>

        {profileNotice ? (
          <p className={`profile-notice ${connectionFailed ? "is-error" : ""}`} role="status">{profileNotice}</p>
        ) : null}
      </div>

      {!setup && <>
      <fieldset className="preferences">
        <legend>Speed</legend>
        <div className="speed-options">
          {SPEED_PRESETS.map(({ label, ...limits }) => (
            <button key={label} type="button" aria-pressed={speed?.label === label}
              onClick={() => onChange({ ...settings, ...limits })}>
              {label}
            </button>
          ))}
        </div>
        <p className="storage-note">
          {speed
            ? "Careful reads more of each page and checks more often. Quick reads less and answers sooner."
            : "You set your own limits under Advanced. Choosing a speed replaces them."}
        </p>
        <label><input type="checkbox" checked={settings.autonomous === true}
          onChange={event => onChange({ ...settings, autonomous: event.target.checked })} />
          Work autonomously</label>
        {settings.autonomous ? (
          <p className="storage-note">
            The agent sends forms and makes choices without asking you, in Jev Fast mode too. This can include posts and purchases.
          </p>
        ) : null}
        <label><input type="checkbox" disabled={settings.autonomous === true}
          checked={!settings.autonomous && settings.askBeforeSending !== false}
          onChange={event => onChange({ ...settings, askBeforeSending: event.target.checked })} />
          Ask me before sending forms</label>
        <label><input type="checkbox" checked={settings.highlightActions !== false}
          onChange={event => onChange({ ...settings, highlightActions: event.target.checked })} />
          Highlight what the agent touches</label>
        <label><input type="checkbox" checked={settings.trustedInput === true}
          onChange={event => onChange({ ...settings, trustedInput: event.target.checked })} />
          Use real mouse and keyboard input</label>
        {settings.trustedInput ? (
          <p className="storage-note">
            For sites that ignore simulated clicks and typing. The browser shows a debugging bar while the agent works.
          </p>
        ) : null}
        <label><input type="checkbox" checked={settings.saveRunHistory}
          onChange={event => onChange({ ...settings, saveRunHistory: event.target.checked })} />
          Save run reports on this computer</label>
      </fieldset>
      <details className="advanced" ref={advancedRef}><summary>Advanced</summary>
        <ChatSuggestions hasMessages={false} running={false} onSelect={() => {}} />
      <details className="settings-accordion">
        <summary>
          <span className="accordion-title">
            <UserCog aria-hidden="true" />
            Profiles
          </span>
          <span className="accordion-meta">
            <span className="accordion-badge">{profiles.length}</span>
            <ChevronRight className="accordion-chevron" aria-hidden="true" />
          </span>
        </summary>
        <div className="settings-accordion-body">
          <div className="inline-control">
            <input
              aria-label="New profile name"
              value={profileName}
              onChange={(event) => setProfileName(event.target.value)}
              placeholder="New profile name (e.g. Work Claude)"
              spellCheck={false}
            />
            <button
              type="button"
              className="primary-button button-with-icon"
              disabled={!profileName.trim()}
              onClick={() => void handleSaveProfile()}
            >
              <Save aria-hidden="true" />
              Save Profile
            </button>
          </div>

          <input
            ref={importInputRef}
            className="sr-only"
            type="file"
            accept="application/json,.json"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              void handleImportProfiles(file);
            }}
          />
          <div className="button-row profile-transfer-actions">
            <button
              type="button"
              className="secondary-button button-with-icon"
              disabled={importingProfiles}
              onClick={() => importInputRef.current?.click()}
            >
              {importingProfiles ? <LoaderCircle className="spin" aria-hidden="true" /> : <Upload aria-hidden="true" />}
              {importingProfiles ? "Importing..." : "Import"}
            </button>
            <button
              type="button"
              className="secondary-button button-with-icon"
              disabled={profiles.length === 0}
              onClick={handleExportProfiles}
            >
              <Download aria-hidden="true" />
              Export
            </button>
            <ConfirmButton
              className="danger-button subtle-danger button-with-icon profile-delete-button"
              aria-label="Delete profile"
              title="Delete selected profile"
              disabled={!selectedProfile || savingSettings}
              confirmLabel="Click again to delete"
              onConfirm={() => void handleDeleteProfile()}
            >
              <Trash2 aria-hidden="true" />
            </ConfirmButton>
          </div>
        </div>
      </details>

      <details className="settings-accordion" ref={modelSectionRef}>
        <summary>
          <span className="accordion-title">
            <SlidersHorizontal aria-hidden="true" />
            Model and limits
          </span>
          <span className="accordion-meta">
            <span className="accordion-badge">{settings.maxSteps} steps</span>
            <ChevronRight className="accordion-chevron" aria-hidden="true" />
          </span>
        </summary>
        <div className="settings-accordion-body">
          {connectionFields}

          <label title="Optional stronger model for summaries, chat answers, completion verification, and visual inspection.">
            Synthesis &amp; vision model
            {availableModels.length > 0 ? (
              <select
                value={settings.synthesisModel || ""}
                onChange={(event) =>
                  onChange({ ...settings, synthesisModel: event.target.value || undefined })
                }
              >
                <option value="">Same as primary model</option>
                {settings.synthesisModel && !availableModels.includes(settings.synthesisModel) ? (
                  <option value={settings.synthesisModel}>{settings.synthesisModel}</option>
                ) : null}
                {availableModels.map((model) => (
                  <option key={model} value={model}>{model}</option>
                ))}
              </select>
            ) : (
              <input
                value={settings.synthesisModel || ""}
                onChange={(event) =>
                  onChange({ ...settings, synthesisModel: event.target.value.trim() || undefined })
                }
                placeholder="Same as primary model"
                spellCheck={false}
              />
            )}
          </label>

          <label
            className="checkbox-setting"
            title="Request non-thinking generation from the provider. Some models require reasoning or ignore unsupported options."
          >
            <input
              type="checkbox"
              checked={settings.disableThinking === true}
              onChange={(event) => onChange({ ...settings, disableThinking: event.target.checked })}
            />
            <span>Disable model thinking</span>
          </label>
          {settings.disableThinking ? <p className="storage-note">Provider/model support required. Mandatory-reasoning models cannot turn thinking off.</p> : null}

          <div className="settings-numeric-grid">
            <label>
              Max steps
              <input
                value={settings.maxSteps}
                min={1}
                step={1}
                type="number"
                onChange={(event) =>
                  onChange({
                    ...settings,
                    maxSteps: Number(event.target.value),
                  })
                }
              />
            </label>

            <label>
              AI timeout (s)
              <input
                value={settings.requestTimeoutSeconds}
                min={MIN_REQUEST_TIMEOUT_SECONDS}
                max={MAX_REQUEST_TIMEOUT_SECONDS}
                type="number"
                onChange={(event) =>
                  onChange({
                    ...settings,
                    requestTimeoutSeconds: Number(event.target.value),
                  })
                }
              />
            </label>

            <label>
              Observation context tokens
              <input
                value={settings.observationTokenLimit ?? DEFAULT_SETTINGS.observationTokenLimit}
                min={1}
                step={1}
                type="number"
                onChange={(event) => onChange({ ...settings, observationTokenLimit: Number(event.target.value) })}
              />
            </label>

            <label>
              Max actions per response
              <input
                value={settings.maxActionsPerResponse ?? DEFAULT_SETTINGS.maxActionsPerResponse}
                min={1}
                step={1}
                type="number"
                onChange={(event) => onChange({ ...settings, maxActionsPerResponse: Number(event.target.value) })}
              />
            </label>

            <label>
              Max parallel tabs
              <input
                value={settings.maxParallelTabs ?? DEFAULT_SETTINGS.maxParallelTabs}
                min={MIN_PARALLEL_TABS}
                max={MAX_PARALLEL_TABS}
                step={1}
                type="number"
                onChange={(event) => onChange({ ...settings, maxParallelTabs: Number(event.target.value) })}
              />
            </label>
          </div>
        </div>
      </details>

      <details className="settings-accordion">
        <summary>
          <span className="accordion-title">
            <Zap aria-hidden="true" />
            Jev Fast Mode
          </span>
          <span className="accordion-meta">
            <span className={`accordion-badge ${jevSelected ? "is-active" : ""}`}>{jevModeLabel}</span>
            <ChevronRight className="accordion-chevron" aria-hidden="true" />
          </span>
        </summary>
        <fieldset className="jev-settings settings-accordion-body">
          <legend className="sr-only">Jev actions (experimental)</legend>
          <label>
            TypeSafe API key
            <input
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="ts_..."
              value={settings.jev?.apiKey || ""}
              onChange={(event) => onChange({ ...settings, jev: withJevApiKey(settings.jev, event.target.value) })}
            />
          </label>
          <div className="jev-mode-control" role="group" aria-label="Jev action mode">
            {(["off", "shadow", "fast"] as const).map((mode) => (
              <button
                type="button"
                key={mode}
                aria-pressed={(settings.jev?.mode || "off") === mode}
                disabled={mode !== "off" && !settings.jev?.apiKey.trim()}
                title={mode === "off" ? "Use only the LLM" : mode === "shadow" ? "Record Jev choices without executing them" : "Jev chooses actions; the LLM supplies missing text or handles unsupported tasks"}
                onClick={() => onChange({ ...settings, jev: { apiKey: settings.jev?.apiKey || "", mode } })}
              >
                {mode === "off" ? "Off" : mode === "shadow" ? "Shadow" : "Fast"}
              </button>
            ))}
          </div>
          <div className="inline-control">
            <input aria-label="Jev model" value={JEV_MODEL} readOnly />
            <button
              type="button"
              className="secondary-button button-with-icon"
              disabled={testingConnection || !settings.jev?.apiKey.trim()}
              onClick={() => void handleTestConnection("jev")}
            >
              {testingConnection ? <LoaderCircle className="spin" aria-hidden="true" /> : <Wifi aria-hidden="true" />}
              Test Jev
            </button>
          </div>
          {jevNotice ? <p className="profile-notice" role="status">{jevNotice}</p> : null}
          <p className="storage-note">Optional TypeSafe hybrid action model. Stays independent of AI profiles and profile exports.</p>
        </fieldset>
      </details>
      </details>
      </>}

      <p className="storage-note settings-footer-note">
        Your key stays in this browser. Use one that you can limit and cancel.
      </p>
    </section>
  );
}

// A newly entered key turns Jev on (Fast); clearing the key turns it off.
function withJevApiKey(jev: JevSettings | undefined, apiKey: string): JevSettings {
  if (!apiKey.trim()) return { apiKey, mode: "off" };
  const mode = jev?.mode || "off";
  return { apiKey, mode: !jev?.apiKey.trim() && mode === "off" ? "fast" : mode };
}
