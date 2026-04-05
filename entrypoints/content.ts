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
const CONTENT_SELECTOR = [
  '#mw-content-text .mw-parser-output > p',
  '#mw-content-text .mw-parser-output > h1',
  '#mw-content-text .mw-parser-output > h2',
  '#mw-content-text .mw-parser-output > h3',
  '#mw-content-text .mw-parser-output > h4',
  '#mw-content-text .mw-parser-output > ul li',
  '#mw-content-text .mw-parser-output > ol li',
  'main#content article p',
  'main#content article h1',
  'main#content article h2',
  'main#content article h3',
  'main#content article h4',
  'main#content article li',
  'article p',
  'article h1',
  'article h2',
  'article h3',
  'article h4',
  'article li',
].join(', ');
const EXCLUDED_CONTAINER_SELECTOR = [
  '.ambox',
  '.gallery',
  '.hatnote',
  '.infobox',
  '.metadata',
  '.mw-authority-control',
  '.mw-empty-elt',
  '.mw-references-wrap',
  '.navbox',
  '.reference',
  '.references',
  '.reflist',
  '.sidebar',
  '.thumb',
  '.toc',
  '.vertical-navbox',
  'figure',
  'table',
].join(', ');
const TEXT_STRIP_SELECTOR = [
  '.mw-editsection',
  '.mw-cite-backlink',
  '.reference',
  'script',
  'style',
  'sup',
].join(', ');
const CJK_CHARACTER_REGEX =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;
const LETTER_CHARACTER_REGEX = /\p{L}/u;
const MIN_PARAGRAPH_LENGTH = 24;
const MIN_PARAGRAPH_WORD_COUNT = 5;
const MIN_PARAGRAPH_CJK_CHARACTER_COUNT = 12;
const MIN_SHORT_BLOCK_LENGTH = 4;
const MIN_SHORT_BLOCK_WORD_COUNT = 1;
const MIN_SHORT_BLOCK_CJK_CHARACTER_COUNT = 2;
const MAX_CONCURRENT_REQUESTS = 3;

type ContentKind = 'paragraph' | 'heading' | 'list-item';
type SupportedContentElement =
  | HTMLHeadingElement
  | HTMLLIElement
  | HTMLParagraphElement;

interface ContentRecord {
  id: string;
  kind: ContentKind;
  element: SupportedContentElement;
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
  private records: ContentRecord[] = [];
  private recordByElement = new WeakMap<Element, ContentRecord>();
  private renderedBlocks = new Map<string, HTMLDivElement>();
  private glossary = new Map<string, string>();
  private queue: ContentRecord[] = [];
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
    this.collectRecords();
    this.log('Collected candidate content blocks.', {
      count: this.records.length,
      reason: this.getReadinessReason(),
    });

    if (!this.isReadyToTranslate()) {
      this.log('Translation is not ready.', {
        reason: this.getReadinessReason(),
      });
      return;
    }

    this.pageSample = this.records
      .slice(0, 6)
      .map((record) => record.text)
      .join('\n\n')
      .slice(0, 4000);

    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) {
            continue;
          }

          const record = this.recordByElement.get(entry.target);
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

    for (const record of this.records) {
      this.observer.observe(record.element);
    }

    for (const record of this.records.slice(0, 4)) {
      this.enqueue(record, true);
    }
  }

  private isReadyToTranslate(): boolean {
    return this.getReadinessReason() === null;
  }

  private getReadinessReason(): string | null {
    if (!this.settings?.enabled || !isWikipediaArticle(window.location.href)) {
      return 'Extension disabled or current page is not an approved Wikipedia article.';
    }

    if (this.records.length === 0) {
      return 'No readable content blocks matched the current selector.';
    }

    return this.settings.llm.apiKey
      ? null
      : 'LLM translation requires an LLM API key.';
  }

  private collectRecords(): void {
    const contentElements = Array.from(
      new Set(document.querySelectorAll<HTMLElement>(CONTENT_SELECTOR)),
    ).filter(
      (element): element is SupportedContentElement =>
        this.isSupportedContentElement(element) &&
        !this.isExcludedElement(element),
    );

    const normalizedRecords = contentElements
      .map((element) => {
        const kind = this.getContentKind(element);
        const text = this.extractText(element, kind);
        return {
          element,
          kind,
          text,
        };
      })
      .filter((record) => this.shouldTranslate(record.text, record.kind));

    this.records = normalizedRecords.map((record, index) => ({
      id: `${record.kind}-${index}`,
      kind: record.kind,
      element: record.element,
      text: record.text,
      index,
    }));

    this.recordByElement = new WeakMap(
      this.records.map((record) => [record.element, record] as const),
    );
  }

  private isSupportedContentElement(
    element: HTMLElement,
  ): element is SupportedContentElement {
    return (
      element instanceof HTMLParagraphElement ||
      element instanceof HTMLLIElement ||
      this.isHeadingElement(element)
    );
  }

  private isHeadingElement(element: Element): element is HTMLHeadingElement {
    return /^H[1-6]$/.test(element.tagName);
  }

  private getContentKind(element: SupportedContentElement): ContentKind {
    if (element instanceof HTMLParagraphElement) {
      return 'paragraph';
    }

    if (element instanceof HTMLLIElement) {
      return 'list-item';
    }

    return 'heading';
  }

  private isExcludedElement(element: SupportedContentElement): boolean {
    return Boolean(element.closest(EXCLUDED_CONTAINER_SELECTOR));
  }

  private extractText(
    element: SupportedContentElement,
    kind: ContentKind,
  ): string {
    const clone = element.cloneNode(true) as HTMLElement;
    for (const removable of clone.querySelectorAll(TEXT_STRIP_SELECTOR)) {
      removable.remove();
    }

    if (kind === 'list-item') {
      for (const nestedList of clone.querySelectorAll('ul, ol, dl')) {
        nestedList.remove();
      }
    }

    return normalizeWhitespace(clone.textContent ?? '');
  }

  private shouldTranslate(text: string, kind: ContentKind): boolean {
    const minLength =
      kind === 'paragraph' ? MIN_PARAGRAPH_LENGTH : MIN_SHORT_BLOCK_LENGTH;
    if (text.length < minLength || !LETTER_CHARACTER_REGEX.test(text)) {
      return false;
    }

    const words = text.split(/\s+/).filter(Boolean);
    const minWordCount =
      kind === 'paragraph'
        ? MIN_PARAGRAPH_WORD_COUNT
        : MIN_SHORT_BLOCK_WORD_COUNT;
    if (words.length >= minWordCount) {
      return true;
    }

    // Japanese, Chinese, and Korean content often has little or no whitespace.
    const cjkCharacters = text.match(CJK_CHARACTER_REGEX)?.length ?? 0;
    const minCjkCharacterCount =
      kind === 'paragraph'
        ? MIN_PARAGRAPH_CJK_CHARACTER_COUNT
        : MIN_SHORT_BLOCK_CJK_CHARACTER_COUNT;
    return cjkCharacters >= minCjkCharacterCount;
  }

  private enqueue(record: ContentRecord, highPriority = false): void {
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
    record: ContentRecord,
    runId: number,
  ): Promise<void> {
    try {
      this.log('Sending content block for translation.', {
        recordId: record.id,
        kind: record.kind,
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
          recordId: record.id,
          error: result?.error ?? 'Translation failed.',
        });
        this.renderError(record, result?.error ?? 'Translation failed.');
        return;
      }

      if (result.skipped || !result.translation) {
        this.log('Translation skipped.', {
          recordId: record.id,
          kind: record.kind,
          detectedLanguage: result.detectedLanguage,
          targetLanguage: this.settings?.targetLanguage ?? 'en',
        });
        this.removeBlock(record.id);
        this.translatedIds.add(record.id);
        return;
      }

      this.mergeGlossary(result.glossaryUpdates);
      this.log('Translation rendered.', {
        recordId: record.id,
        kind: record.kind,
        provider: result.provider ?? 'llm',
      });
      this.renderTranslation(record, result.translation, result.provider ?? 'llm');
      this.translatedIds.add(record.id);
    } catch (error) {
      if (runId === this.currentRunId) {
        debugError(
          this.settings?.debug,
          'content',
          `Unexpected error while translating ${record.id} (${record.kind}).`,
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
    const record = this.records[index];
    return record?.text ?? '';
  }

  private selectGlossary(record: ContentRecord): GlossaryEntry[] {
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

  private ensureBlock(record: ContentRecord, text: string): HTMLDivElement {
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
    block.dataset.kind = record.kind;
    this.insertBlock(record, block);
    this.renderedBlocks.set(record.id, block);
    return block;
  }

  private insertBlock(record: ContentRecord, block: HTMLDivElement): void {
    if (record.kind !== 'list-item') {
      record.element.insertAdjacentElement('afterend', block);
      return;
    }

    const nestedList = record.element.querySelector(
      ':scope > ul, :scope > ol, :scope > dl',
    );
    if (nestedList) {
      record.element.insertBefore(block, nestedList);
      return;
    }

    record.element.append(block);
  }

  private renderTranslation(
    record: ContentRecord,
    translation: string,
    provider: 'llm',
  ): void {
    const block = this.ensureBlock(record, translation);
    block.textContent = translation;
    block.classList.remove(BLOCK_LOADING_CLASS, BLOCK_ERROR_CLASS);
    block.dataset.provider = provider;
  }

  private renderError(record: ContentRecord, error: string): void {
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
