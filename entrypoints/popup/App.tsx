import { useEffect, useRef, useState } from 'react';
import {
  createOriginPattern,
  DEFAULT_SETTINGS,
  getSettings,
  saveSettings,
  touchSettingsRevision,
  type ExtensionSettings,
} from '@/lib/shared';
import './App.css';

const READY_STATUS = 'Changes apply immediately.';
const TEXT_INPUT_SAVE_DELAY_MS = 500;

type PermissionState = 'ready' | 'invalid-base-url' | 'missing-host-permission';
type PendingSave = {
  settings: ExtensionSettings;
  requestPermission: boolean;
};
type SaveMode = 'immediate' | 'debounced';
type StatusTone = 'ready' | 'pending' | 'warning';

function App() {
  const [settings, setSettings] = useState<ExtensionSettings>(DEFAULT_SETTINGS);
  const [status, setStatus] = useState<string>('Loading settings...');
  const [isReady, setIsReady] = useState(false);
  const isMountedRef = useRef(true);
  const isSavingRef = useRef(false);
  const pendingSaveRef = useRef<PendingSave | null>(null);
  const scheduledSaveRef = useRef<PendingSave | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settingsRef = useRef(DEFAULT_SETTINGS);
  const statusTone = getStatusTone(status);

  useEffect(() => {
    isMountedRef.current = true;
    void loadSettings();

    return () => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }

      scheduledSaveRef.current = null;
      isMountedRef.current = false;
    };
  }, []);

  async function loadSettings() {
    try {
      const stored = await getSettings();
      if (!isMountedRef.current) {
        return;
      }

      settingsRef.current = stored;
      setSettings(stored);
      setIsReady(true);
      setStatus(READY_STATUS);
    } catch (error) {
      if (!isMountedRef.current) {
        return;
      }

      setStatus(
        error instanceof Error ? error.message : 'Failed to load settings.',
      );
    }
  }

  function updateSettings(
    updater: (current: ExtensionSettings) => ExtensionSettings,
    requestPermission = false,
    saveMode: SaveMode = 'immediate',
  ) {
    const nextSettings = updater(settingsRef.current);
    settingsRef.current = nextSettings;
    setSettings(nextSettings);

    if (!isReady) {
      return;
    }

    setStatus('Saving changes...');
    if (saveMode === 'debounced') {
      scheduleSave(nextSettings, requestPermission);
      return;
    }

    flushScheduledSave();
    queueSave(nextSettings, requestPermission);
  }

  function updateRoot<K extends keyof ExtensionSettings>(key: K, value: ExtensionSettings[K]) {
    updateSettings((current) => ({
      ...current,
      [key]: value,
    }), false, key === 'enabled' ? 'immediate' : 'debounced');
  }

  function updateLlm<K extends keyof ExtensionSettings['llm']>(key: K, value: ExtensionSettings['llm'][K]) {
    updateSettings(
      (current) => ({
        ...current,
        llm: {
          ...current.llm,
          [key]: value,
        },
      }),
      key === 'baseUrl' || key === 'apiKey',
      'debounced',
    );
  }

  function scheduleSave(nextSettings: ExtensionSettings, requestPermission: boolean) {
    scheduledSaveRef.current = {
      settings: nextSettings,
      requestPermission:
        requestPermission || scheduledSaveRef.current?.requestPermission || false,
    };

    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
    }

    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      const scheduledSave = scheduledSaveRef.current;
      scheduledSaveRef.current = null;
      if (!scheduledSave) {
        return;
      }

      queueSave(scheduledSave.settings, scheduledSave.requestPermission);
    }, TEXT_INPUT_SAVE_DELAY_MS);
  }

  function flushScheduledSave() {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }

    const scheduledSave = scheduledSaveRef.current;
    scheduledSaveRef.current = null;
    if (!scheduledSave) {
      return;
    }

    queueSave(scheduledSave.settings, scheduledSave.requestPermission);
  }

  function queueSave(nextSettings: ExtensionSettings, requestPermission: boolean) {
    pendingSaveRef.current = {
      settings: nextSettings,
      requestPermission:
        requestPermission || pendingSaveRef.current?.requestPermission || false,
    };

    if (isSavingRef.current) {
      return;
    }

    void flushSaveQueue();
  }

  async function flushSaveQueue() {
    if (isSavingRef.current) {
      return;
    }

    isSavingRef.current = true;

    try {
      while (pendingSaveRef.current) {
        const nextSettings = pendingSaveRef.current;
        pendingSaveRef.current = null;
        const nextStatus = await persistSettings(
          nextSettings.settings,
          nextSettings.requestPermission,
        );

        if (!isMountedRef.current) {
          return;
        }

        if (!pendingSaveRef.current) {
          setStatus(nextStatus);
        }
      }
    } catch (error) {
      if (isMountedRef.current) {
        setStatus(error instanceof Error ? error.message : 'Failed to save settings.');
      }
    } finally {
      isSavingRef.current = false;

      if (pendingSaveRef.current) {
        void flushSaveQueue();
      }
    }
  }

  async function persistSettings(
    nextSettings: ExtensionSettings,
    requestPermission: boolean,
  ): Promise<string> {
    await saveSettings(nextSettings);
    const permissionState = requestPermission
      ? await ensureHostPermission(nextSettings)
      : await inspectHostPermission(nextSettings);
    return buildStatusMessage(nextSettings.llm.baseUrl, permissionState);
  }

  async function inspectHostPermission(
    nextSettings: ExtensionSettings,
  ): Promise<PermissionState> {
    if (!nextSettings.llm.apiKey.trim()) {
      return 'ready';
    }

    const originPattern = createOriginPattern(nextSettings.llm.baseUrl);
    if (!originPattern) {
      return 'invalid-base-url';
    }

    const hasPermission = await browser.permissions.contains({
      origins: [originPattern],
    });
    if (hasPermission) {
      return 'ready';
    }

    return 'missing-host-permission';
  }

  async function ensureHostPermission(
    nextSettings: ExtensionSettings,
  ): Promise<PermissionState> {
    const permissionState = await inspectHostPermission(nextSettings);
    if (permissionState !== 'missing-host-permission') {
      return permissionState;
    }

    const originPattern = createOriginPattern(nextSettings.llm.baseUrl);
    if (!originPattern) {
      return 'invalid-base-url';
    }

    const granted = await browser.permissions.request({
      origins: [originPattern],
    });

    if (granted) {
      await touchSettingsRevision();
    }

    return granted ? 'ready' : 'missing-host-permission';
  }

  function buildStatusMessage(baseUrl: string, permissionState: PermissionState): string {
    if (permissionState === 'invalid-base-url') {
      return 'Changes saved. Enter a valid LLM base URL to enable translation.';
    }

    if (permissionState === 'missing-host-permission') {
      const originPattern = createOriginPattern(baseUrl);
      return originPattern
        ? `Changes saved. Chrome still needs host permission for ${originPattern} before it can call your LLM endpoint.`
        : READY_STATUS;
    }

    return READY_STATUS;
  }

  return (
    <main className="app-shell">
      <header className="app-header">
        <div className="app-title-row">
          <div className="app-title-copy">
            <h1>Immersive Translate</h1>
            <p>
              Turn supported Wikipedia pages into a cleaner bilingual view powered
              by your OpenAI-compatible LLM endpoint.
            </p>
          </div>
        </div>
      </header>

      <section className="panel panel--primary">
        <label className="setting-row setting-row--featured">
          <div className="setting-copy">
            <span className="setting-title">Enable translation</span>
            <small>
              Show translated paragraphs directly under the original text.
            </small>
          </div>

          <span className="switch">
            <input
              className="switch-input"
              type="checkbox"
              checked={settings.enabled}
              onChange={(event) => updateRoot('enabled', event.target.checked)}
            />
            <span className="switch-track" aria-hidden="true">
              <span className="switch-thumb" />
            </span>
          </span>
        </label>

        <label className="field">
          <span>Target language code</span>
          <input
            value={settings.targetLanguage}
            onChange={(event) => updateRoot('targetLanguage', event.target.value)}
            onBlur={flushScheduledSave}
            placeholder="en or zh-CN"
          />
          <small>Use standard language codes like `en`, `zh-CN`, or `ja`.</small>
        </label>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>LLM Endpoint</h2>
          <p>Use any OpenAI-compatible `/chat/completions` provider.</p>
        </div>

        <label className="field">
          <span>Base URL</span>
          <input
            value={settings.llm.baseUrl}
            onChange={(event) => updateLlm('baseUrl', event.target.value)}
            onBlur={flushScheduledSave}
            placeholder="https://api.openai.com/v1"
          />
          <small>
            The extension expects an OpenAI-compatible `/chat/completions` API.
          </small>
        </label>

        <label className="field">
          <span>Model</span>
          <input
            value={settings.llm.model}
            onChange={(event) => updateLlm('model', event.target.value)}
            onBlur={flushScheduledSave}
            placeholder="gpt-4.1-mini"
          />
        </label>

        <label className="field">
          <span>LLM API key</span>
          <input
            type="password"
            value={settings.llm.apiKey}
            onChange={(event) => updateLlm('apiKey', event.target.value)}
            onBlur={flushScheduledSave}
            placeholder="Required for translation"
          />
        </label>
      </section>

      <p className={`app-status app-status--${statusTone}`} aria-live="polite">
        {status}
      </p>
    </main>
  );
}

function getStatusTone(status: string): StatusTone {
  if (status === READY_STATUS) {
    return 'ready';
  }

  if (status === 'Loading settings...' || status === 'Saving changes...') {
    return 'pending';
  }

  return 'warning';
}

export default App;
