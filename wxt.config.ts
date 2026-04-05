import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifest: {
    name: 'Immersive Translate Prototype',
    description:
      'Displays translated Wikipedia paragraphs below the original text with an OpenAI-compatible LLM.',
    permissions: ['storage'],
    host_permissions: ['https://translation.googleapis.com/*'],
    optional_host_permissions: ['https://*/*', 'http://*/*'],
    action: {
      default_title: 'Immersive Translate Prototype',
    },
  },
});
