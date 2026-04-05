import { useEffect, useState } from 'react';
import {
  createOriginPattern,
  DEFAULT_SETTINGS,
  getSettings,
  normalizeBaseUrl,
  normalizeLanguageCode,
  saveSettings,
  type ExtensionSettings,
} from '@/lib/shared';
import './App.css';

function App() {
  const [settings, setSettings] = useState<ExtensionSettings>(DEFAULT_SETTINGS);
  const [status, setStatus] = useState<string>('Loading settings...');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void loadSettings();
  }, []);

  async function loadSettings() {
    const stored = await getSettings();
    setSettings(stored);
    setStatus('Wikipedia pages will update after you save.');
  }

  function updateRoot<K extends keyof ExtensionSettings>(
    key: K,
    value: ExtensionSettings[K],
  ) {
    setSettings((current) => ({
      ...current,
      [key]: value,
    }));
  }

  function updateLlm<K extends keyof ExtensionSettings['llm']>(
    key: K,
    value: ExtensionSettings['llm'][K],
  ) {
    setSettings((current) => ({
      ...current,
      llm: {
        ...current.llm,
        [key]: value,
      },
    }));
  }

  async function handleSave() {
    setSaving(true);
    setStatus('Saving settings...');

    try {
      const nextSettings: ExtensionSettings = {
        ...settings,
        targetLanguage: normalizeLanguageCode(settings.targetLanguage),
        llm: {
          ...settings.llm,
          baseUrl: normalizeBaseUrl(settings.llm.baseUrl),
        },
      };

      const originPattern = createOriginPattern(nextSettings.llm.baseUrl);
      if (nextSettings.llm.apiKey && !originPattern) {
        throw new Error('Enter a valid LLM base URL before saving.');
      }

      if (nextSettings.llm.apiKey && originPattern) {
        const hasPermission = await browser.permissions.contains({
          origins: [originPattern],
        });

        if (!hasPermission) {
          const granted = await browser.permissions.request({
            origins: [originPattern],
          });

          if (!granted) {
            throw new Error(
              `Chrome needs host permission for ${originPattern} before it can call your LLM endpoint.`,
            );
          }
        }
      }

      await saveSettings(nextSettings);
      setSettings(nextSettings);
      setStatus('Saved. Open Wikipedia and the visible paragraphs will update immediately.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Failed to save settings.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="app-shell">
      <section className="hero">
        <p className="eyebrow">Chrome prototype</p>
        <h1>Immersive Translate</h1>
        <p className="hero-copy">
          Translates approved Wikipedia paragraphs under the original text.
          Translation is always handled by your OpenAI-compatible LLM endpoint.
          A Google API key is optional and only used for page-language detection.
        </p>
      </section>

      <section className="panel">
        <label className="toggle-row">
          <span>Enable translation</span>
          <input
            type="checkbox"
            checked={settings.enabled}
            onChange={(event) => updateRoot('enabled', event.target.checked)}
          />
        </label>

        <label className="toggle-row">
          <span>Debug logging</span>
          <input
            type="checkbox"
            checked={settings.debug}
            onChange={(event) => updateRoot('debug', event.target.checked)}
          />
        </label>

        <label className="field">
          <span>Target language code</span>
          <input
            value={settings.targetLanguage}
            onChange={(event) => updateRoot('targetLanguage', event.target.value)}
            placeholder="en or zh-CN"
          />
          <small>Use standard language codes like `en`, `zh-CN`, or `ja`.</small>
        </label>
      </section>

      <section className="panel">
        <h2>Optional language detection</h2>
        <label className="field">
          <span>Google API key</span>
          <input
            type="password"
            value={settings.googleApiKey}
            onChange={(event) => updateRoot('googleApiKey', event.target.value)}
            placeholder="Optional: page language detection"
          />
          <small>
            This is only used to detect the page language so the extension can skip
            translation when the article already matches your target language.
          </small>
        </label>
      </section>

      <section className="panel">
        <h2>LLM Endpoint</h2>
        <label className="field">
          <span>Base URL</span>
          <input
            value={settings.llm.baseUrl}
            onChange={(event) => updateLlm('baseUrl', event.target.value)}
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
            placeholder="gpt-4.1-mini"
          />
        </label>

        <label className="field">
          <span>LLM API key</span>
          <input
            type="password"
            value={settings.llm.apiKey}
            onChange={(event) => updateLlm('apiKey', event.target.value)}
            placeholder="Required for translation"
          />
        </label>
      </section>

      <section className="panel compact">
        <p className="site-note">
          Approved sites for this prototype: <strong>Wikipedia article pages only</strong>.
        </p>
        <p className="status">{status}</p>
        <button onClick={() => void handleSave()} disabled={saving}>
          {saving ? 'Saving...' : 'Save settings'}
        </button>
      </section>
    </main>
  );
}

export default App;
