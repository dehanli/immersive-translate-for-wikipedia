import {
  debugError,
  debugLog,
  getSettings,
  limitText,
  type TranslateParagraphMessage,
} from '@/lib/shared';
import { translateParagraph } from '@/lib/translation-service';

export default defineBackground(() => {
  browser.runtime.onMessage.addListener(async (message: unknown) => {
    if (!isTranslateParagraphMessage(message)) {
      return undefined;
    }

    const settings = await getSettings();
    debugLog(settings.debug, 'background', 'Received translate request.', {
      pageUrl: message.payload.pageUrl,
      targetLanguage: message.payload.targetLanguage,
      paragraphPreview: limitText(message.payload.paragraphText, 120),
    });

    try {
      return await translateParagraph(message.payload, settings);
    } catch (error) {
      debugError(settings.debug, 'background', 'Unhandled background error.', error);
      throw error;
    }
  });
});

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
