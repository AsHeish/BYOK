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
  resolveModelApi,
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
  OpenAiApi,
  Provider,
} from "../../shared/types";

interface SettingsPanelProps {
  settings: AgentSettings;
  onChange: (settings: AgentSettings) => void;
  onSave: () => Promise<void>;
  onTestConnection: (settings: AgentSettings, target?: "jev") => Promise<{ latencyMs: number }>;
}

export function SettingsPanel({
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

  async function refreshProfiles() {
    const nextProfiles = await loadConfigurationProfiles();
    setProfiles(nextProfiles);
    setSelectedProfileId((current) =>
      current && nextProfiles.some((profile) => profile.id === current)
        ? current
        : nextProfiles[0]?.id || "",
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

  async function handleTestConnection(target?: "jev") {
    const showNotice = target === "jev" ? setJevNotice : setProfileNotice;
    setTestingConnection(true);
    showNotice("Testing connection...");
    try {
      const result = await onTestConnection(settings, target);
      showNotice(`${target === "jev" ? "Jev connection" : "Connection"} successful (${result.latencyMs.toLocaleString()} ms).`);
    } catch (error) {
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

          {isCustomOrLocal ? (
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
            />
          </label>

          <div className="model-field-row">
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
            className="secondary-button button-with-icon"
            disabled={testingConnection || !hasRequiredCredentials(settings) || !settings.model.trim()}
            onClick={() => void handleTestConnection()}
          >
            {testingConnection ? <LoaderCircle className="spin" aria-hidden="true" /> : <Wifi aria-hidden="true" />}
            {testingConnection ? "Testing..." : "Test Connection"}
          </button>
          <button
            type="button"
            className="primary-button button-with-icon"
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
          <p className="profile-notice" role="status">{profileNotice}</p>
        ) : null}
      </div>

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
            <button
              type="button"
              className="danger-button subtle-danger button-with-icon profile-delete-button"
              aria-label="Delete profile"
              title="Delete selected profile"
              disabled={!selectedProfile || savingSettings}
              onClick={() => void handleDeleteProfile()}
            >
              <Trash2 aria-hidden="true" />
            </button>
          </div>
        </div>
      </details>

      <details className="settings-accordion">
        <summary>
          <span className="accordion-title">
            <SlidersHorizontal aria-hidden="true" />
            Advanced
          </span>
          <span className="accordion-meta">
            <span className="accordion-badge">{settings.maxSteps} steps</span>
            <ChevronRight className="accordion-chevron" aria-hidden="true" />
          </span>
        </summary>
        <div className="settings-accordion-body">
          {!isCustomOrLocal ? (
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

          {settings.provider === "openai" ? (
            <label>
              OpenAI endpoint
              <select
                value={resolveModelApi(settings)}
                onChange={(event) => onChange({ ...settings, openAiApi: event.target.value as OpenAiApi })}
              >
                <option value="responses">Responses (/responses)</option>
                <option value="chat">Chat Completions (/chat/completions)</option>
              </select>
            </label>
          ) : null}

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

      <p className="storage-note settings-footer-note">
        Stored locally in this browser profile. Use scoped, revocable keys.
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
