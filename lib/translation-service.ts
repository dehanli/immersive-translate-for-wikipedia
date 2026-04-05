import {
  debugError,
  debugLog,
  type ExtensionSettings,
  type GlossaryEntry,
  type TranslateParagraphResult,
  limitText,
  normalizeBaseUrl,
  normalizeWhitespace,
  sameBaseLanguage,
} from '@/lib/shared';

interface TranslationInput {
  pageKey: string;
  pageTitle: string;
  pageUrl: string;
  sampleText: string;
  paragraphText: string;
  contextBefore: string;
  contextAfter: string;
  targetLanguage: string;
  glossary: GlossaryEntry[];
}

interface PageCache {
  detectedLanguage?: string;
}

interface CachedTranslation extends TranslateParagraphResult {
  ok: true;
  translation: string;
  glossaryUpdates: GlossaryEntry[];
}

const pageCache = new Map<string, PageCache>();
const translationCache = new Map<string, CachedTranslation>();

const CHAT_COMPLETIONS_PATH = '/chat/completions';

export async function translateParagraph(
  input: TranslationInput,
  settings: ExtensionSettings,
): Promise<TranslateParagraphResult> {
  let detectedLanguage: string | undefined;
  try {
    detectedLanguage = await detectPageLanguage(input, settings);
  } catch {
    detectedLanguage = undefined;
  }

  if (sameBaseLanguage(detectedLanguage, input.targetLanguage)) {
    debugLog(
      settings.debug,
      'background',
      'Skipping paragraph because source and target languages match.',
      {
        detectedLanguage,
        targetLanguage: input.targetLanguage,
        paragraphPreview: limitText(input.paragraphText, 120),
      },
    );

    return {
      ok: true,
      skipped: true,
      detectedLanguage,
      glossaryUpdates: [],
    };
  }

  const cacheKey = createCacheKey(input, settings, detectedLanguage);
  const cached = translationCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  try {
    const result = await translateWithLlm(input, settings, detectedLanguage);

    debugLog(settings.debug, 'background', 'Translation completed.', {
      provider: 'llm',
      detectedLanguage,
      targetLanguage: input.targetLanguage,
      paragraphPreview: limitText(input.paragraphText, 120),
    });

    translationCache.set(cacheKey, result);
    return result;
  } catch (error) {
    debugError(settings.debug, 'background', 'Provider llm failed.', error);
    return {
      ok: false,
      detectedLanguage,
      glossaryUpdates: [],
      error:
        error instanceof Error
          ? error.message
          : 'Translation failed. Add a valid LLM API key.',
    };
  }
}

async function detectPageLanguage(
  input: TranslationInput,
  settings: ExtensionSettings,
): Promise<string | undefined> {
  const cached = pageCache.get(input.pageKey)?.detectedLanguage;
  if (cached) {
    return cached;
  }

  if (!settings.googleApiKey) {
    return undefined;
  }

  const sample = normalizeWhitespace(
    [input.pageTitle, input.sampleText].filter(Boolean).join('\n\n'),
  );
  if (!sample) {
    return undefined;
  }

  const response = await fetch(
    `https://translation.googleapis.com/language/translate/v2/detect?key=${encodeURIComponent(settings.googleApiKey)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      },
      body: new URLSearchParams({
        q: limitText(sample, 4000),
      }),
    },
  );

  if (!response.ok) {
    throw new Error(await formatError(response, 'Google language detection failed'));
  }

  const payload = (await response.json()) as {
    data?: {
      detections?:
        | Array<Array<{ language?: string }>>
        | Array<{ language?: string }>;
    };
  };

  const firstDetection = payload.data?.detections?.[0];
  const detectedLanguage = Array.isArray(firstDetection)
    ? firstDetection[0]?.language
    : firstDetection?.language;

  debugLog(settings.debug, 'background', 'Detected page language.', {
    detectedLanguage,
    pageKey: input.pageKey,
  });

  if (detectedLanguage) {
    pageCache.set(input.pageKey, { detectedLanguage });
  }

  return detectedLanguage;
}

async function translateWithLlm(
  input: TranslationInput,
  settings: ExtensionSettings,
  detectedLanguage: string | undefined,
): Promise<CachedTranslation> {
  if (!settings.llm.apiKey) {
    throw new Error('An LLM API key is required for LLM translation.');
  }

  const glossary = input.glossary.slice(0, 10);
  const response = await fetch(getChatCompletionsUrl(settings.llm.baseUrl), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.llm.apiKey}`,
    },
    body: JSON.stringify({
      model: settings.llm.model,
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content: [
            'You are a paragraph-level translation engine for a browser extension.',
            'Translate only the current paragraph.',
            'Use surrounding context only to resolve ambiguity and pronouns.',
            'Keep terminology consistent with the provided glossary.',
            'Preserve facts, formatting meaning, names, references, numbers, and tone.',
            'Do not explain the translation.',
            'Return JSON only with this shape:',
            '{"translation":"...","glossaryUpdates":[{"source":"...","target":"..."}]}',
            'Include at most 6 glossaryUpdates, and only when a term is reusable later in the document.',
          ].join(' '),
        },
        {
          role: 'user',
          content: JSON.stringify({
            sourceLanguageHint: detectedLanguage ?? null,
            targetLanguage: input.targetLanguage,
            pageTitle: input.pageTitle,
            pageUrl: input.pageUrl,
            contextBefore: limitText(input.contextBefore, 600),
            currentParagraph: input.paragraphText,
            contextAfter: limitText(input.contextAfter, 600),
            glossary,
          }),
        },
      ],
    }),
  });

  if (!response.ok) {
    throw new Error(await formatError(response, 'LLM translation failed'));
  }

  const payload = (await response.json()) as {
    choices?: Array<{
      message?: {
        content?: string | Array<{ type?: string; text?: string }>;
      };
    }>;
  };

  const content = readMessageContent(payload.choices?.[0]?.message?.content);
  if (!content) {
    throw new Error('The LLM returned an empty response.');
  }

  const parsed = parseLlmPayload(content);
  return {
    ok: true,
    translation: parsed.translation,
    provider: 'llm',
    detectedLanguage,
    glossaryUpdates: parsed.glossaryUpdates,
  };
}

function createCacheKey(
  input: TranslationInput,
  settings: ExtensionSettings,
  detectedLanguage: string | undefined,
): string {
  return JSON.stringify({
    paragraphText: input.paragraphText,
    targetLanguage: input.targetLanguage,
    detectedLanguage,
    llmBaseUrl: normalizeBaseUrl(settings.llm.baseUrl),
    llmModel: settings.llm.model,
    glossary: input.glossary,
  });
}

function getChatCompletionsUrl(baseUrl: string): string {
  const normalized = normalizeBaseUrl(baseUrl);
  if (normalized.endsWith(CHAT_COMPLETIONS_PATH)) {
    return normalized;
  }

  return `${normalized}${CHAT_COMPLETIONS_PATH}`;
}

function readMessageContent(
  content: string | Array<{ type?: string; text?: string }> | undefined,
): string {
  if (typeof content === 'string') {
    return content;
  }

  return (
    content
      ?.filter((item) => item.type === 'text' && item.text)
      .map((item) => item.text)
      .join('\n') ?? ''
  );
}

function parseLlmPayload(content: string): {
  translation: string;
  glossaryUpdates: GlossaryEntry[];
} {
  const parsed = JSON.parse(extractJsonObject(content));
  const translation = normalizeWhitespace(parsed.translation ?? '');
  if (!translation) {
    throw new Error('The LLM response did not include a translation.');
  }

  return {
    translation,
    glossaryUpdates: sanitizeGlossary(parsed.glossaryUpdates),
  };
}

function sanitizeGlossary(entries: unknown): GlossaryEntry[] {
  if (!Array.isArray(entries)) {
    return [];
  }

  return entries
    .map((entry) => {
      if (!entry || typeof entry !== 'object') {
        return null;
      }

      const source = normalizeWhitespace(String((entry as GlossaryEntry).source ?? ''));
      const target = normalizeWhitespace(String((entry as GlossaryEntry).target ?? ''));
      if (!source || !target) {
        return null;
      }

      return { source, target };
    })
    .filter((entry): entry is GlossaryEntry => Boolean(entry))
    .slice(0, 6);
}

function extractJsonObject(content: string): string {
  const trimmed = content.trim();
  try {
    JSON.parse(trimmed);
    return trimmed;
  } catch {
    const start = trimmed.indexOf('{');
    if (start < 0) {
      throw new Error('The LLM response was not valid JSON.');
    }

    let depth = 0;
    let inString = false;
    let isEscaped = false;
    for (let index = start; index < trimmed.length; index += 1) {
      const character = trimmed[index];

      if (isEscaped) {
        isEscaped = false;
        continue;
      }

      if (character === '\\') {
        isEscaped = true;
        continue;
      }

      if (character === '"') {
        inString = !inString;
        continue;
      }

      if (inString) {
        continue;
      }

      if (character === '{') {
        depth += 1;
      } else if (character === '}') {
        depth -= 1;
        if (depth === 0) {
          return trimmed.slice(start, index + 1);
        }
      }
    }
  }

  throw new Error('The LLM response did not contain a complete JSON object.');
}

async function formatError(response: Response, prefix: string): Promise<string> {
  const text = await response.text();
  const suffix = text ? `: ${limitText(text, 300)}` : '';
  return `${prefix} (${response.status})${suffix}`;
}
