import {
  type ExtensionSettings,
  type GlossaryEntry,
  type TranslateParagraphResult,
  limitText,
  normalizeBaseUrl,
  normalizeWhitespace,
  stripUnpairedSurrogates,
} from '@/lib/shared';

interface TranslationInput {
  pageTitle: string;
  pageUrl: string;
  sourceLanguageHint: string;
  paragraphText: string;
  contextBefore: string;
  contextAfter: string;
  targetLanguage: string;
  glossary: GlossaryEntry[];
}

interface CachedTranslation extends TranslateParagraphResult {
  ok: true;
  translation: string;
  glossaryUpdates: GlossaryEntry[];
}

const translationCache = new Map<string, CachedTranslation>();

const CHAT_COMPLETIONS_PATH = '/chat/completions';

export async function translateParagraph(
  input: TranslationInput,
  settings: ExtensionSettings,
): Promise<TranslateParagraphResult> {
  const cacheKey = createCacheKey(input, settings);
  const cached = translationCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  try {
    const result = await translateWithLlm(input, settings);

    translationCache.set(cacheKey, result);
    return result;
  } catch (error) {
    console.error('[immersive-translate][background] Provider llm failed.', error);
    return {
      ok: false,
      glossaryUpdates: [],
      error:
        error instanceof Error
          ? error.message
          : 'Translation failed. Add a valid LLM API key.',
    };
  }
}

async function translateWithLlm(
  input: TranslationInput,
  settings: ExtensionSettings,
): Promise<CachedTranslation> {
  if (!settings.llm.apiKey) {
    throw new Error('An LLM API key is required for LLM translation.');
  }

  const glossary = sanitizeGlossaryForPrompt(input.glossary.slice(0, 10));
  const response = await fetch(getChatCompletionsUrl(settings.llm.baseUrl), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.llm.apiKey}`,
    },
    body: JSON.stringify({
      model: sanitizePromptText(settings.llm.model),
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content: [
            'You are a paragraph-level translation engine for a browser extension.',
            'Detect the source language from the current paragraph.',
            'The source paragraph may be in any language, including Chinese, Arabic, Hebrew, Russian, Vietnamese, and mixed-language text.',
            'Translate only the current paragraph.',
            'Translate into the requested target language even when the target is provided as a language code such as en or zh-CN.',
            'Treat the page language hint as supporting context, not as the source of truth.',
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
          content: buildTranslationPrompt(input, glossary),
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
    label: buildTranslationLabel(settings.llm.model, input.targetLanguage),
    glossaryUpdates: parsed.glossaryUpdates,
  };
}

function buildTranslationLabel(model: string, targetLanguage: string): string {
  const normalizedTargetLanguage = targetLanguage.trim() || 'target language';
  return `Translated by ${model} to ${normalizedTargetLanguage}`;
}

function createCacheKey(
  input: TranslationInput,
  settings: ExtensionSettings,
): string {
  return JSON.stringify({
    sourceLanguageHint: sanitizePromptText(input.sourceLanguageHint),
    paragraphText: sanitizePromptText(input.paragraphText),
    targetLanguage: sanitizePromptText(input.targetLanguage),
    llmBaseUrl: normalizeBaseUrl(settings.llm.baseUrl),
    llmModel: sanitizePromptText(settings.llm.model),
    glossary: sanitizeGlossaryForPrompt(input.glossary),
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

function sanitizePromptText(value: string): string {
  return stripUnpairedSurrogates(value);
}

function buildTranslationPrompt(
  input: TranslationInput,
  glossary: GlossaryEntry[],
): string {
  return [
    `Target language: ${sanitizePromptText(input.targetLanguage)}`,
    input.sourceLanguageHint
      ? `Page language hint: ${sanitizePromptText(input.sourceLanguageHint)}`
      : '',
    `Page title: ${sanitizePromptText(input.pageTitle)}`,
    `Page URL: ${sanitizePromptText(input.pageUrl)}`,
    `Context before:\n${limitText(input.contextBefore, 600) || '(none)'}`,
    `Current paragraph:\n${sanitizePromptText(input.paragraphText)}`,
    `Context after:\n${limitText(input.contextAfter, 600) || '(none)'}`,
    glossary.length > 0
      ? `Glossary:\n${formatGlossaryForPrompt(glossary)}`
      : 'Glossary:\n(none)',
  ]
    .filter(Boolean)
    .join('\n\n');
}

function formatGlossaryForPrompt(entries: GlossaryEntry[]): string {
  return entries
    .map(
      (entry) =>
        `- ${sanitizePromptText(entry.source)} => ${sanitizePromptText(entry.target)}`,
    )
    .join('\n');
}

function sanitizeGlossaryForPrompt(entries: GlossaryEntry[]): GlossaryEntry[] {
  return entries
    .map((entry) => {
      const source = sanitizePromptText(entry.source);
      const target = sanitizePromptText(entry.target);

      if (!source || !target) {
        return null;
      }

      return { source, target };
    })
    .filter((entry): entry is GlossaryEntry => Boolean(entry));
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
