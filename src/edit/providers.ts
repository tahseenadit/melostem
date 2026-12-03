/** AI providers the editor can use (with the user's own key). */
export const PROVIDERS = [
  { id: 'anthropic', name: 'Claude (Anthropic)', ready: true, keyHint: 'sk-ant-…' },
  { id: 'openai', name: 'OpenAI (coming soon)', ready: false, keyHint: 'sk-…' },
  { id: 'gemini', name: 'Gemini (coming soon)', ready: false, keyHint: 'AIza…' },
] as const;
