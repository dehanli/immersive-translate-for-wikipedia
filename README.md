# Immersive LLM Translation for Wikipedia

Chrome extension that injects LLM translation (BYOK OpenAI Compatible) directly below the original paragraph on certain sites.

For now: Wikipedia articles only.

## What It Looks Like

![Wikipedia translation demo](./image.png)

## Usage

1. Install dependencies:

```bash
npm install
```

2. Build the extension:

```bash
npm run build
```

3. In Chrome, open `chrome://extensions`, enable Developer mode, and load the unpacked extension from `.output/chrome-mv3/`.
4. Open the extension popup and fill in:
   - target language
   - LLM base URL (OpenAI Compatible)
   - model name
   - LLM API key

Run `npm run build` again after code changes, then reload the unpacked extension in Chrome.

## Context-aware Translation

Each request sends:

- the current paragraph
- the previous paragraph
- the next paragraph
- the page title
- a rolling glossary extracted from earlier translated paragraphs

That gives the LLM enough local context to resolve ambiguous terms and pronouns while keeping latency low enough for interactive reading.

## Notes

- The popup requests runtime host permission for the configured LLM endpoint.
- API keys are stored in extension local storage.
