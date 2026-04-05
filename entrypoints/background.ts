import {
  createOriginPattern,
  getSettings,
  type GetTranslationReadinessMessage,
  touchSettingsRevision,
  type TranslationReadinessResult,
  type TranslateParagraphMessage,
  type TranslateParagraphResult,
} from '@/lib/shared';
import { translateParagraph } from '@/lib/translation-service';

export default defineBackground(() => {
  browser.permissions.onAdded.addListener(() => {
    void touchSettingsRevision();
  });

  browser.permissions.onRemoved.addListener(() => {
    void touchSettingsRevision();
  });

  browser.runtime.onMessage.addListener(async (message: unknown) => {
    if (isGetTranslationReadinessMessage(message)) {
      const settings = await getSettings();
      return getTranslationReadiness(settings);
    }

    if (!isTranslateParagraphMessage(message)) {
      return undefined;
    }

    const settings = await getSettings();
    const readiness = await getTranslationReadiness(settings);
    if (!readiness.ready) {
      return {
        ok: false,
        glossaryUpdates: [],
        error: readiness.reason ?? 'Translation is not ready yet.',
      } satisfies TranslateParagraphResult;
    }

    try {
      return await translateParagraph(message.payload, settings);
    } catch (error) {
      console.error(
        '[immersive-translate][background] Unhandled background error.',
        error,
      );
      throw error;
    }
  });
});

function isGetTranslationReadinessMessage(
  message: unknown,
): message is GetTranslationReadinessMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    (message as { type?: string }).type === 'get-translation-readiness'
  );
}

function isTranslateParagraphMessage(
  message: unknown,
): message is TranslateParagraphMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    (message as { type?: string }).type === 'translate-paragraph'
  );
}

async function getTranslationReadiness(
  settings: Awaited<ReturnType<typeof getSettings>>,
): Promise<TranslationReadinessResult> {
  if (!settings.llm.apiKey.trim()) {
    return {
      ready: false,
      reason: 'LLM translation requires an LLM API key.',
    };
  }

  const originPattern = createOriginPattern(settings.llm.baseUrl);
  if (!originPattern) {
    return {
      ready: false,
      reason: 'Enter a valid LLM base URL to enable translation.',
    };
  }

  const hasPermission = await browser.permissions.contains({
    origins: [originPattern],
  });
  if (!hasPermission) {
    return {
      ready: false,
      reason: `Grant host permission for ${originPattern} in the extension popup before translating.`,
    };
  }

  return { ready: true };
}
