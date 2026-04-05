# Immersive LLM Translation for Wikipedia

Chrome extension that injects LLM translation (BYOK OpenAI Compatible) directly below the original paragraph on certain sites.

For now: Wikipedia articles only.

## Usage

1. Install dependencies:

```bash
npm install
```

2. Start the WXT development build:

```bash
npm run dev
```

3. In Chrome, click **Load unpacked**, and select `.output/chrome-mv3`.
4. Open the extension popup and fill in:
   - target language
   - LLM base URL (OpenAI Compatible)
   - model name
   - LLM API key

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
