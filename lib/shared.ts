export type TranslationProvider = 'llm';

export interface LlmSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface ExtensionSettings {
  enabled: boolean;
  debug: boolean;
  targetLanguage: string;
  googleApiKey: string;
  llm: LlmSettings;
}

export interface GlossaryEntry {
  source: string;
  target: string;
}

export interface TranslateParagraphMessage {
  type: 'translate-paragraph';
  payload: {
    pageKey: string;
    pageTitle: string;
    pageUrl: string;
    sampleText: string;
    paragraphText: string;
    contextBefore: string;
    contextAfter: string;
    targetLanguage: string;
    glossary: GlossaryEntry[];
  };
}

export interface TranslateParagraphResult {
  ok: boolean;
  translation?: string;
  provider?: TranslationProvider;
  detectedLanguage?: string;
  glossaryUpdates: GlossaryEntry[];
  skipped?: boolean;
  error?: string;
}

const SETTINGS_KEY = 'settings';

export const DEFAULT_SETTINGS: ExtensionSettings = {
  enabled: true,
  debug: false,
  targetLanguage: 'en',
  googleApiKey: '',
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

export function mergeSettings(
  partial: Partial<ExtensionSettings> | undefined,
): ExtensionSettings {
  return {
    enabled: partial?.enabled ?? DEFAULT_SETTINGS.enabled,
    debug: partial?.debug ?? DEFAULT_SETTINGS.debug,
    targetLanguage: normalizeLanguageCode(
      partial?.targetLanguage ?? DEFAULT_SETTINGS.targetLanguage,
    ),
    googleApiKey: partial?.googleApiKey?.trim() ?? DEFAULT_SETTINGS.googleApiKey,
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
    return (
      parsed.hostname.endsWith('.wikipedia.org') &&
      parsed.pathname.startsWith('/wiki/')
    );
  } catch {
    return false;
  }
}

export function sameBaseLanguage(
  first: string | undefined,
  second: string | undefined,
): boolean {
  return baseLanguage(first) === baseLanguage(second);
}

export function baseLanguage(value: string | undefined): string {
  return value?.toLowerCase().split('-')[0] ?? '';
}

export function limitText(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}...`;
}

export function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function debugLog(
  enabled: boolean | undefined,
  scope: string,
  message: string,
  details?: unknown,
): void {
  if (!enabled) {
    return;
  }

  if (details === undefined) {
    console.log(`[immersive-translate][${scope}] ${message}`);
    return;
  }

  console.log(`[immersive-translate][${scope}] ${message}`, details);
}

export function debugError(
  enabled: boolean | undefined,
  scope: string,
  message: string,
  error: unknown,
): void {
  console.error(`[immersive-translate][${scope}] ${message}`, error);

  if (enabled) {
    console.log(`[immersive-translate][${scope}] ${message}`, error);
  }
}
