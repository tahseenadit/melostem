/** AI providers the editor can use (with the user's own key). */
export const PROVIDERS = [
  { id: 'anthropic', name: 'Claude (Anthropic)', short: 'Claude', ready: true, keyHint: 'sk-ant-…', keyUrl: 'https://platform.claude.com/settings/keys' },
  { id: 'openai', name: 'OpenAI (coming soon)', short: 'OpenAI', ready: false, keyHint: 'sk-…', keyUrl: 'https://platform.openai.com/api-keys' },
  { id: 'gemini', name: 'Gemini (coming soon)', short: 'Gemini', ready: false, keyHint: 'AIza…', keyUrl: 'https://aistudio.google.com/apikey' },
] as const;
