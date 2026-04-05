import {
  debugError,
  debugLog,
  getSettings,
  isWikipediaArticle,
  limitText,
  normalizeWhitespace,
  type ExtensionSettings,
  type GlossaryEntry,
  type TranslateParagraphMessage,
  type TranslateParagraphResult,
} from '@/lib/shared';

const STYLE_ID = 'immersive-translate-style';
const BLOCK_CLASS = 'immersive-translate-block';
const BLOCK_LOADING_CLASS = 'immersive-translate-loading';
const BLOCK_ERROR_CLASS = 'immersive-translate-error';
const PARAGRAPH_SELECTOR =
  '#mw-content-text .mw-parser-output > p, main#content article p, article p';
const CJK_CHARACTER_REGEX =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;
const MIN_PARAGRAPH_LENGTH = 24;
const MIN_WORD_COUNT = 5;
const MIN_CJK_CHARACTER_COUNT = 12;
const MAX_CONCURRENT_REQUESTS = 3;

interface ParagraphRecord {
  id: string;
  element: HTMLParagraphElement;
  text: string;
  index: number;
}

export default defineContentScript({
  matches: ['*://*.wikipedia.org/wiki/*'],
  runAt: 'document_idle',
  async main() {
    if (!isWikipediaArticle(window.location.href)) {
      return;
    }

    const translator = new WikipediaParagraphTranslator();
    await translator.start();
  },
});

class WikipediaParagraphTranslator {
  private settings: ExtensionSettings | null = null;
  private paragraphs: ParagraphRecord[] = [];
  private paragraphByElement = new WeakMap<Element, ParagraphRecord>();
  private renderedBlocks = new Map<string, HTMLDivElement>();
  private glossary = new Map<string, string>();
  private queue: ParagraphRecord[] = [];
  private queuedIds = new Set<string>();
  private translatedIds = new Set<string>();
  private inFlightIds = new Set<string>();
  private observer: IntersectionObserver | null = null;
  private currentRunId = 0;
  private pageSample = '';

  async start(): Promise<void> {
    this.injectStyles();
    this.settings = await getSettings();
    this.log('Content script started.', {
      url: window.location.href,
      settings: summarizeSettings(this.settings),
    });
    await this.refresh();

    browser.storage.onChanged.addListener(async (changes, areaName) => {
      if (areaName !== 'local' || !changes.settings) {
        return;
      }

      this.settings = await getSettings();
      this.log('Settings changed. Refreshing page translations.', {
        settings: summarizeSettings(this.settings),
      });
      await this.refresh();
    });
  }

  private async refresh(): Promise<void> {
    this.currentRunId += 1;
    this.queue = [];
    this.queuedIds.clear();
    this.translatedIds.clear();
    this.inFlightIds.clear();
    this.glossary.clear();
    this.disconnectObserver();
    this.removeBlocks();
    this.collectParagraphs();
    this.log('Collected candidate paragraphs.', {
      count: this.paragraphs.length,
      reason: this.getReadinessReason(),
    });

    if (!this.isReadyToTranslate()) {
      this.log('Translation is not ready.', {
        reason: this.getReadinessReason(),
      });
      return;
    }

    this.pageSample = this.paragraphs
      .slice(0, 6)
      .map((paragraph) => paragraph.text)
      .join('\n\n')
      .slice(0, 4000);

    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) {
            continue;
          }

          const record = this.paragraphByElement.get(entry.target);
          if (!record) {
            continue;
          }

          this.enqueue(record, true);
        }
      },
      {
        rootMargin: '400px 0px',
      },
    );

    for (const paragraph of this.paragraphs) {
      this.observer.observe(paragraph.element);
    }

    for (const paragraph of this.paragraphs.slice(0, 4)) {
      this.enqueue(paragraph, true);
    }
  }

  private isReadyToTranslate(): boolean {
    return this.getReadinessReason() === null;
  }

  private getReadinessReason(): string | null {
    if (!this.settings?.enabled || !isWikipediaArticle(window.location.href)) {
      return 'Extension disabled or current page is not an approved Wikipedia article.';
    }

    if (this.paragraphs.length === 0) {
      return 'No readable paragraphs matched the current selector.';
    }

    return this.settings.llm.apiKey
      ? null
      : 'LLM translation requires an LLM API key.';
  }

  private collectParagraphs(): void {
    const paragraphElements = Array.from(
      new Set(document.querySelectorAll<HTMLParagraphElement>(PARAGRAPH_SELECTOR)),
    );

    const normalizedParagraphs = paragraphElements
      .map((element) => {
        const text = normalizeWhitespace(element.textContent ?? '');
        return {
          element,
          text,
        };
      })
      .filter((paragraph) => this.shouldTranslate(paragraph.text));

    this.paragraphs = normalizedParagraphs.map((paragraph, index) => ({
      id: `paragraph-${index}`,
      element: paragraph.element,
      text: paragraph.text,
      index,
    }));

    this.paragraphByElement = new WeakMap(
      this.paragraphs.map((paragraph) => [paragraph.element, paragraph] as const),
    );
  }

  private shouldTranslate(text: string): boolean {
    if (text.length < MIN_PARAGRAPH_LENGTH) {
      return false;
    }

    const words = text.split(/\s+/).filter(Boolean);
    if (words.length >= MIN_WORD_COUNT) {
      return true;
    }

    // Japanese, Chinese, and Korean paragraphs often have little or no whitespace.
    const cjkCharacters = text.match(CJK_CHARACTER_REGEX)?.length ?? 0;
    return cjkCharacters >= MIN_CJK_CHARACTER_COUNT;
  }

  private enqueue(record: ParagraphRecord, highPriority = false): void {
    if (
      this.translatedIds.has(record.id) ||
      this.queuedIds.has(record.id) ||
      this.inFlightIds.has(record.id)
    ) {
      return;
    }

    this.queuedIds.add(record.id);
    if (highPriority) {
      this.queue.unshift(record);
    } else {
      this.queue.push(record);
    }

    this.ensureBlock(record, 'Translating...');
    void this.pumpQueue();
  }

  private async pumpQueue(): Promise<void> {
    while (
      this.inFlightIds.size < MAX_CONCURRENT_REQUESTS &&
      this.queue.length > 0
    ) {
      const record = this.queue.shift();
      if (!record) {
        return;
      }

      this.queuedIds.delete(record.id);
      this.inFlightIds.add(record.id);
      void this.translateRecord(record, this.currentRunId);
    }
  }

  private async translateRecord(
    record: ParagraphRecord,
    runId: number,
  ): Promise<void> {
    try {
      this.log('Sending paragraph for translation.', {
        paragraphId: record.id,
        preview: limitText(record.text, 120),
      });

      const message: TranslateParagraphMessage = {
        type: 'translate-paragraph',
        payload: {
          pageKey: window.location.href,
          pageTitle: document.title,
          pageUrl: window.location.href,
          sampleText: this.pageSample,
          paragraphText: record.text,
          contextBefore: this.getContext(record.index - 1),
          contextAfter: this.getContext(record.index + 1),
          targetLanguage: this.settings?.targetLanguage ?? 'en',
          glossary: this.selectGlossary(record),
        },
      };

      const result = (await browser.runtime.sendMessage(
        message,
      )) as TranslateParagraphResult;

      if (runId !== this.currentRunId) {
        return;
      }

      if (!result?.ok) {
        this.log('Translation failed.', {
          paragraphId: record.id,
          error: result?.error ?? 'Translation failed.',
        });
        this.renderError(record, result?.error ?? 'Translation failed.');
        return;
      }

      if (result.skipped || !result.translation) {
        this.log('Translation skipped.', {
          paragraphId: record.id,
          detectedLanguage: result.detectedLanguage,
          targetLanguage: this.settings?.targetLanguage ?? 'en',
        });
        this.removeBlock(record.id);
        this.translatedIds.add(record.id);
        return;
      }

      this.mergeGlossary(result.glossaryUpdates);
      this.log('Translation rendered.', {
        paragraphId: record.id,
        provider: result.provider ?? 'llm',
      });
      this.renderTranslation(record, result.translation, result.provider ?? 'llm');
      this.translatedIds.add(record.id);
    } catch (error) {
      if (runId === this.currentRunId) {
        debugError(
          this.settings?.debug,
          'content',
          `Unexpected error while translating ${record.id}.`,
          error,
        );
        this.renderError(
          record,
          error instanceof Error ? error.message : 'Translation failed.',
        );
      }
    } finally {
      this.inFlightIds.delete(record.id);
      void this.pumpQueue();
    }
  }

  private getContext(index: number): string {
    const paragraph = this.paragraphs[index];
    return paragraph?.text ?? '';
  }

  private selectGlossary(record: ParagraphRecord): GlossaryEntry[] {
    const searchWindow = [
      this.getContext(record.index - 1),
      record.text,
      this.getContext(record.index + 1),
    ]
      .join(' ')
      .toLowerCase();

    return Array.from(this.glossary.entries())
      .filter(([source]) => searchWindow.includes(source.toLowerCase()))
      .slice(0, 8)
      .map(([source, target]) => ({ source, target }));
  }

  private mergeGlossary(entries: GlossaryEntry[]): void {
    for (const entry of entries) {
      if (!this.glossary.has(entry.source)) {
        this.glossary.set(entry.source, entry.target);
      }
    }
  }

  private ensureBlock(record: ParagraphRecord, text: string): HTMLDivElement {
    const existing = this.renderedBlocks.get(record.id);
    if (existing) {
      existing.textContent = text;
      existing.classList.add(BLOCK_LOADING_CLASS);
      existing.classList.remove(BLOCK_ERROR_CLASS);
      return existing;
    }

    const block = document.createElement('div');
    block.className = `${BLOCK_CLASS} ${BLOCK_LOADING_CLASS}`;
    block.textContent = text;
    record.element.insertAdjacentElement('afterend', block);
    this.renderedBlocks.set(record.id, block);
    return block;
  }

  private renderTranslation(
    record: ParagraphRecord,
    translation: string,
    provider: 'llm',
  ): void {
    const block = this.ensureBlock(record, translation);
    block.textContent = translation;
    block.classList.remove(BLOCK_LOADING_CLASS, BLOCK_ERROR_CLASS);
    block.dataset.provider = provider;
  }

  private renderError(record: ParagraphRecord, error: string): void {
    const block = this.ensureBlock(record, error);
    block.textContent = error;
    block.classList.remove(BLOCK_LOADING_CLASS);
    block.classList.add(BLOCK_ERROR_CLASS);
    block.dataset.provider = 'error';
  }

  private removeBlock(recordId: string): void {
    const block = this.renderedBlocks.get(recordId);
    block?.remove();
    this.renderedBlocks.delete(recordId);
  }

  private removeBlocks(): void {
    for (const block of this.renderedBlocks.values()) {
      block.remove();
    }

    this.renderedBlocks.clear();
  }

  private disconnectObserver(): void {
    this.observer?.disconnect();
    this.observer = null;
  }

  private injectStyles(): void {
    if (document.getElementById(STYLE_ID)) {
      return;
    }

    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .${BLOCK_CLASS} {
        margin: 0.55rem 0 1.15rem;
        padding: 0.75rem 0.9rem;
        border-left: 3px solid #7a93d8;
        border-radius: 0 10px 10px 0;
        background: linear-gradient(135deg, rgba(235, 241, 255, 0.95), rgba(244, 247, 255, 0.98));
        color: #1c2841;
        font-size: 0.98em;
        line-height: 1.65;
        white-space: pre-wrap;
        box-shadow: 0 10px 25px rgba(37, 63, 108, 0.08);
      }

      .${BLOCK_CLASS}::before {
        content: attr(data-provider);
        display: block;
        margin-bottom: 0.4rem;
        color: #556b99;
        font-size: 0.72em;
        font-weight: 700;
        letter-spacing: 0.08em;
        text-transform: uppercase;
      }

      .${BLOCK_LOADING_CLASS} {
        color: #556b99;
      }

      .${BLOCK_LOADING_CLASS}::before {
        content: 'Translating';
      }

      .${BLOCK_ERROR_CLASS} {
        border-left-color: #c26a6a;
        background: rgba(255, 243, 243, 0.98);
        color: #8a2c2c;
      }

      .${BLOCK_ERROR_CLASS}::before {
        content: 'Translation error';
        color: #a44343;
      }
    `;

    document.head.appendChild(style);
  }

  private log(message: string, details?: unknown): void {
    debugLog(this.settings?.debug, 'content', message, details);
  }
}

function summarizeSettings(settings: ExtensionSettings | null): Record<string, unknown> {
  if (!settings) {
    return {};
  }

  return {
    enabled: settings.enabled,
    debug: settings.debug,
    targetLanguage: settings.targetLanguage,
    hasGoogleApiKey: Boolean(settings.googleApiKey),
    hasLlmApiKey: Boolean(settings.llm.apiKey),
    llmBaseUrl: settings.llm.baseUrl,
    llmModel: settings.llm.model,
  };
}
