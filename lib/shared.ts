export type TranslationProvider = 'llm';

export interface LlmSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface ExtensionSettings {
  enabled: boolean;
  targetLanguage: string;
  llm: LlmSettings;
}

export interface GlossaryEntry {
  source: string;
  target: string;
}

export interface TranslateParagraphMessage {
  type: 'translate-paragraph';
  payload: {
    pageTitle: string;
    pageUrl: string;
    sourceLanguageHint: string;
    paragraphText: string;
    contextBefore: string;
    contextAfter: string;
    targetLanguage: string;
    glossary: GlossaryEntry[];
  };
}

export interface GetTranslationReadinessMessage {
  type: 'get-translation-readiness';
}

export interface TranslateParagraphResult {
  ok: boolean;
  translation?: string;
  provider?: TranslationProvider;
  label?: string;
  glossaryUpdates: GlossaryEntry[];
  error?: string;
}

export interface TranslationReadinessResult {
  ready: boolean;
  reason?: string;
}

const SETTINGS_KEY = 'settings';
export const SETTINGS_REVISION_KEY = 'settingsRevision';

export const DEFAULT_SETTINGS: ExtensionSettings = {
  enabled: true,
  targetLanguage: 'en',
  llm: {
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4.1-mini',
  },
};

export async function getSettings(): Promise<ExtensionSettings> {
  const stored = await browser.storage.local.get(SETTINGS_KEY);
  return mergeSettings(
    stored[SETTINGS_KEY] as Partial<ExtensionSettings> | undefined,
  );
}

export async function saveSettings(settings: ExtensionSettings): Promise<void> {
  await browser.storage.local.set({
    [SETTINGS_KEY]: mergeSettings(settings),
  });
}

export async function touchSettingsRevision(): Promise<void> {
  await browser.storage.local.set({
    [SETTINGS_REVISION_KEY]: Date.now(),
  });
}

export function mergeSettings(
  partial: Partial<ExtensionSettings> | undefined,
): ExtensionSettings {
  return {
    enabled: partial?.enabled ?? DEFAULT_SETTINGS.enabled,
    targetLanguage: normalizeLanguageCode(
      partial?.targetLanguage ?? DEFAULT_SETTINGS.targetLanguage,
    ),
    llm: {
      ...DEFAULT_SETTINGS.llm,
      ...partial?.llm,
      baseUrl: normalizeBaseUrl(
        partial?.llm?.baseUrl ?? DEFAULT_SETTINGS.llm.baseUrl,
      ),
      apiKey: partial?.llm?.apiKey?.trim() ?? DEFAULT_SETTINGS.llm.apiKey,
      model: partial?.llm?.model?.trim() ?? DEFAULT_SETTINGS.llm.model,
    },
  };
}

export function normalizeLanguageCode(value: string): string {
  return value.trim() || DEFAULT_SETTINGS.targetLanguage;
}

export function normalizeBaseUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return DEFAULT_SETTINGS.llm.baseUrl;
  }

  return trimmed.replace(/\/+$/, '');
}

export function createOriginPattern(baseUrl: string): string | null {
  try {
    const parsed = new URL(normalizeBaseUrl(baseUrl));
    return `${parsed.protocol}//${parsed.host}/*`;
  } catch {
    return null;
  }
}

export function isWikipediaArticle(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (!parsed.hostname.endsWith('.wikipedia.org')) {
      return false;
    }

    if (parsed.pathname.startsWith('/wiki/')) {
      return true;
    }

    return (
      parsed.hostname === 'zh.wikipedia.org' &&
      /^\/zh(?:-[a-z]+)?\/[^/?#]+$/i.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

export function limitText(value: string, maxLength: number): string {
  const sanitized = stripUnpairedSurrogates(value);
  const characters = Array.from(sanitized);
  return characters.length <= maxLength
    ? sanitized
    : `${characters.slice(0, maxLength).join('')}...`;
}

export function stripUnpairedSurrogates(value: string): string {
  let sanitized = '';

  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);

    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const nextCodeUnit = value.charCodeAt(index + 1);
      if (nextCodeUnit >= 0xdc00 && nextCodeUnit <= 0xdfff) {
        sanitized += value[index] + value[index + 1];
        index += 1;
      }
      continue;
    }

    if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      continue;
    }

    sanitized += value[index];
  }

  return sanitized;
}

export function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}
