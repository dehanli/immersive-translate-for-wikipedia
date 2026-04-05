# Immersive Translate Prototype

Chrome extension prototype that injects a translated paragraph directly below the original paragraph on approved sites. Right now the approved site list is intentionally small: Wikipedia article pages only.

## What it does

- Watches visible Wikipedia paragraphs and translates them one paragraph at a time.
- Uses your own OpenAI-compatible LLM endpoint for translation.
- Can optionally use Google Cloud Translation Basic `v2` language detection for a fast source-language hint.
- Updates the current page immediately after you save settings in the popup. No page refresh is required.

## Why this is context-aware without being slow

The extension does **not** send words one by one. That would destroy context and terminology consistency.

Instead, each request sends:

- the current paragraph
- the previous paragraph
- the next paragraph
- the page title
- a rolling glossary extracted from earlier translated paragraphs

That gives the LLM enough local context to resolve ambiguous terms and pronouns while keeping latency low enough for interactive reading.

### Best implementation strategy for consistent terminology

The most practical pattern is:

1. Translate one paragraph at a time for fast UI updates.
2. Provide neighboring paragraphs as context, but ask the model to translate only the current paragraph.
3. Maintain a small document-level glossary in memory.
4. Feed glossary entries back into later prompts so repeated terms stay stable.

That is what this prototype implements.

## Architecture

### `entrypoints/content.ts`

- Runs only on `*://*.wikipedia.org/wiki/*`.
- Finds readable paragraphs.
- Prioritizes paragraphs near the viewport with `IntersectionObserver`.
- Inserts a translation block directly after each original paragraph.
- Listens for extension setting changes and re-renders the page immediately.

### `entrypoints/background.ts`

- Receives paragraph translation requests from the content script.
- Loads settings from `browser.storage.local`.
- Optionally detects the page language with Google.
- Routes every translation request to your LLM endpoint.
- Caches per-paragraph results in memory for the current extension session.

### `entrypoints/popup/App.tsx`

- Lets you configure:
  - target language
  - LLM base URL
  - LLM model
  - LLM API key
  - optional Google API key for language detection only
- Requests Chrome permission for your chosen LLM host at save time.

## LLM assumption

The current implementation expects an **OpenAI-compatible** chat completions endpoint:

```text
POST {baseUrl}/chat/completions
Authorization: Bearer <your-key>
```

If your provider is not OpenAI-compatible, this prototype will need a provider adapter.

## Setup

1. Prepare an OpenAI-compatible API key and base URL.
2. Optional: create a Google Cloud API key for `translation.googleapis.com` if you want Google-based page language detection.
3. Install dependencies:

```bash
npm install
```

4. Start Chrome development mode:

```bash
npm run dev
```

5. Open the popup, save your settings, and then open a Wikipedia article page.

## Notes

- This is a Chrome-first prototype. The popup requests runtime host permission for the configured LLM endpoint.
- API keys are stored in extension local storage for prototype convenience.
- For production, you would probably want stronger key-handling, better site adapters, and optional batching/prefetch logic.
