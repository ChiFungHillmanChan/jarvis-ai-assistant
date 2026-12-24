import { invoke } from '@tauri-apps/api/core';

/** The one AI JARVIS uses (setup step 1). See commands/ai_choice.rs. */
export type AiProvider = 'ollama' | 'openai' | 'gemini' | 'claude' | 'compatible' | 'jarvis_ai';
export interface AiChoice { provider: AiProvider; apiKey?: string; baseUrl?: string; model?: string }
export interface CurrentAi { provider: AiProvider | 'bedrock' | string; label: string; model: string | null; base_url: string | null }

/** Tests the choice, then saves it. With `keepChosen`, for a choice the user did not make, an AI chosen by then is kept and this rejects. */
export const chooseAi = (choice: AiChoice, keepChosen = false) => invoke<CurrentAi>('choose_ai', keepChosen ? { choice, keepChosen } : { choice });
export const currentAi = () => invoke<CurrentAi | null>('current_ai');
export const listAiModels = (provider: AiProvider, baseUrl?: string, apiKey?: string) =>
  invoke<string[]>('list_ai_models', { provider, baseUrl, apiKey });
