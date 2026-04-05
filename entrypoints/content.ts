import {
  type GetTranslationReadinessMessage,
  SETTINGS_REVISION_KEY,
  getSettings,
  isWikipediaArticle,
  normalizeWhitespace,
  type ExtensionSettings,
  type GlossaryEntry,
  type TranslationReadinessResult,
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
  '#mw-content-text .mw-parser-output > .mw-heading > h1',
  '#mw-content-text .mw-parser-output > .mw-heading > h2',
  '#mw-content-text .mw-parser-output > .mw-heading > h3',
  '#mw-content-text .mw-parser-output > .mw-heading > h4',
  '#mw-content-text .mw-parser-output > dl > dt',
  '#mw-content-text .mw-parser-output > ul li',
  '#mw-content-text .mw-parser-output > ol li',
  'main#content article p',
  'main#content article h1',
  'main#content article h2',
  'main#content article h3',
  'main#content article h4',
  'main#content article .mw-heading > h1',
  'main#content article .mw-heading > h2',
  'main#content article .mw-heading > h3',
  'main#content article .mw-heading > h4',
  'main#content article dl > dt',
  'main#content article li',
  'article p',
  'article h1',
  'article h2',
  'article h3',
  'article h4',
  'article .mw-heading > h1',
  'article .mw-heading > h2',
  'article .mw-heading > h3',
  'article .mw-heading > h4',
  'article dl > dt',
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
const LETTER_CHARACTER_REGEX = /\p{L}/u;
const LETTER_CHARACTER_COUNT_REGEX = /\p{L}/gu;
const WORD_SEGMENTER =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'word' })
    : null;
const MIN_PARAGRAPH_LENGTH = 16;
const MIN_PARAGRAPH_WORD_COUNT = 5;
const MIN_PARAGRAPH_LETTER_COUNT = 12;
const MIN_SHORT_BLOCK_LENGTH = 4;
const MIN_SHORT_BLOCK_WORD_COUNT = 1;
const MIN_SHORT_BLOCK_LETTER_COUNT = 2;
const MAX_CONCURRENT_REQUESTS = 3;

type ContentKind = 'paragraph' | 'heading' | 'list-item' | 'definition-item';
type SupportedContentElement =
  | HTMLHeadingElement
  | HTMLLIElement
  | HTMLParagraphElement
  | HTMLElement;

interface ContentRecord {
  id: string;
  kind: ContentKind;
  element: SupportedContentElement;
  renderTarget: HTMLElement;
  text: string;
  index: number;
}

function countLetters(text: string): number {
  return text.match(LETTER_CHARACTER_COUNT_REGEX)?.length ?? 0;
}

function countWordLikeSegments(text: string): number {
  if (!WORD_SEGMENTER) {
    return text.split(/\s+/).filter(Boolean).length;
  }

  let count = 0;
  for (const segment of WORD_SEGMENTER.segment(text)) {
    if (segment.isWordLike) {
      count += 1;
    }
  }

  return count;
}

export default defineContentScript({
  matches: ['*://*.wikipedia.org/*'],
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

  async start(): Promise<void> {
    this.injectStyles();
    this.settings = await getSettings();
    await this.refresh();

    browser.storage.onChanged.addListener(async (changes, areaName) => {
      if (
        areaName !== 'local' ||
        (!changes.settings && !changes[SETTINGS_REVISION_KEY])
      ) {
        return;
      }

      this.settings = await getSettings();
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

    const readinessReason = await this.getReadinessReason();
    if (readinessReason) {
      return;
    }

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

  private async getReadinessReason(): Promise<string | null> {
    if (!this.settings?.enabled || !isWikipediaArticle(window.location.href)) {
      return 'Extension disabled or current page is not an approved Wikipedia article.';
    }

    if (this.records.length === 0) {
      return 'No readable content blocks matched the current selector.';
    }

    try {
      const result = (await browser.runtime.sendMessage({
        type: 'get-translation-readiness',
      } satisfies GetTranslationReadinessMessage)) as TranslationReadinessResult;
      return result.ready ? null : result.reason ?? 'Translation is not ready yet.';
    } catch (error) {
      return error instanceof Error
        ? error.message
        : 'Translation is not ready yet.';
    }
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
      .map((element) => this.buildRecord(element))
      .filter(
        (
          record,
        ): record is Omit<ContentRecord, 'id' | 'index'> & {
          text: string;
        } => Boolean(record && this.shouldTranslate(record.text, record.kind)),
      );

    this.records = normalizedRecords.map((record, index) => ({
      id: `${record.kind}-${index}`,
      kind: record.kind,
      element: record.element,
      renderTarget: record.renderTarget,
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
      this.isHeadingElement(element) ||
      this.isDefinitionTermElement(element)
    );
  }

  private isHeadingElement(element: Element): element is HTMLHeadingElement {
    return /^H[1-6]$/.test(element.tagName);
  }

  private isDefinitionTermElement(element: Element): element is HTMLElement {
    return element.tagName === 'DT';
  }

  private buildRecord(
    element: SupportedContentElement,
  ): Omit<ContentRecord, 'id' | 'index'> | null {
    if (this.isDefinitionTermElement(element)) {
      return this.buildDefinitionRecord(element);
    }

    const kind = this.getContentKind(element);
    return {
      element,
      renderTarget: element,
      kind,
      text: this.extractText(element, kind),
    };
  }

  private buildDefinitionRecord(
    termElement: HTMLElement,
  ): Omit<ContentRecord, 'id' | 'index'> | null {
    const termText = this.extractText(termElement, 'definition-item');
    if (!termText) {
      return null;
    }

    const descriptionElements = this.getDefinitionDescriptionElements(termElement);
    const descriptionText = descriptionElements
      .map((element) => this.extractText(element, 'definition-item'))
      .filter(Boolean);

    return {
      element: termElement,
      renderTarget: descriptionElements.at(-1) ?? termElement,
      kind: 'definition-item',
      text: normalizeWhitespace([termText, ...descriptionText].join(': ')),
    };
  }

  private getDefinitionDescriptionElements(termElement: HTMLElement): HTMLElement[] {
    const descriptionElements: HTMLElement[] = [];
    let sibling = termElement.nextElementSibling;

    while (sibling instanceof HTMLElement && sibling.tagName === 'DD') {
      if (!this.isExcludedElement(sibling)) {
        descriptionElements.push(sibling);
      }

      sibling = sibling.nextElementSibling;
    }

    return descriptionElements;
  }

  private getContentKind(element: SupportedContentElement): ContentKind {
    if (element instanceof HTMLParagraphElement) {
      return 'paragraph';
    }

    if (element instanceof HTMLLIElement) {
      return 'list-item';
    }

    return this.isHeadingElement(element) ? 'heading' : 'definition-item';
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

    if (kind === 'list-item' || kind === 'definition-item') {
      for (const nestedList of clone.querySelectorAll('ul, ol, dl')) {
        nestedList.remove();
      }
    }

    return normalizeWhitespace(clone.textContent ?? '');
  }

  private shouldTranslate(text: string, kind: ContentKind): boolean {
    if (!LETTER_CHARACTER_REGEX.test(text)) {
      return false;
    }

    const minLength =
      kind === 'paragraph' ? MIN_PARAGRAPH_LENGTH : MIN_SHORT_BLOCK_LENGTH;
    const minWordCount =
      kind === 'paragraph'
        ? MIN_PARAGRAPH_WORD_COUNT
        : MIN_SHORT_BLOCK_WORD_COUNT;
    const words = countWordLikeSegments(text);
    if (text.length >= minLength && words >= minWordCount) {
      return true;
    }

    // Fall back to a script-agnostic letter count so compact or non-whitespace
    // writing systems still translate reliably.
    const minLetterCount =
      kind === 'paragraph'
        ? MIN_PARAGRAPH_LETTER_COUNT
        : MIN_SHORT_BLOCK_LETTER_COUNT;
    return countLetters(text) >= minLetterCount;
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
      const message: TranslateParagraphMessage = {
        type: 'translate-paragraph',
        payload: {
          pageTitle: document.title,
          pageUrl: window.location.href,
          sourceLanguageHint: this.getSourceLanguageHint(),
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
        this.renderError(record, result?.error ?? 'Translation failed.');
        return;
      }

      if (!result.translation) {
        this.renderError(record, 'Translation failed.');
        return;
      }

      this.mergeGlossary(result.glossaryUpdates);
      this.renderTranslation(
        record,
        result.translation,
        result.label ?? 'Translated',
      );
      this.translatedIds.add(record.id);
    } catch (error) {
      if (runId === this.currentRunId) {
        console.error(
          `[immersive-translate][content] Unexpected error while translating ${record.id} (${record.kind}).`,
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

  private getSourceLanguageHint(): string {
    const htmlLanguage = document.documentElement.lang;
    if (htmlLanguage) {
      return normalizeWhitespace(htmlLanguage);
    }

    return normalizeWhitespace(window.location.hostname.split('.')[0] ?? '');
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
    if (record.kind === 'list-item') {
      const nestedList = record.renderTarget.querySelector(
        ':scope > ul, :scope > ol, :scope > dl',
      );
      if (nestedList) {
        record.renderTarget.insertBefore(block, nestedList);
        return;
      }

      record.renderTarget.append(block);
      return;
    }

    if (record.kind === 'definition-item') {
      record.renderTarget.append(block);
      return;
    }

    record.renderTarget.insertAdjacentElement('afterend', block);
  }

  private renderTranslation(
    record: ContentRecord,
    translation: string,
    label: string,
  ): void {
    const block = this.ensureBlock(record, translation);
    block.textContent = translation;
    block.classList.remove(BLOCK_LOADING_CLASS, BLOCK_ERROR_CLASS);
    block.dataset.label = label;
  }

  private renderError(record: ContentRecord, error: string): void {
    const block = this.ensureBlock(record, error);
    block.textContent = error;
    block.classList.remove(BLOCK_LOADING_CLASS);
    block.classList.add(BLOCK_ERROR_CLASS);
    block.dataset.label = 'Translation error';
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
        content: attr(data-label);
        display: block;
        margin-bottom: 0.4rem;
        color: #556b99;
        font-size: 0.72em;
        font-weight: 700;
        letter-spacing: 0.08em;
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
}
