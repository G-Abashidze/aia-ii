/**
 * Built-in provider presets. Plain data, safe for main and renderer.
 */
import type { ProviderKind, ProviderPresetId } from './types';

export interface ProviderPreset {
  id: ProviderPresetId;
  kind: ProviderKind;
  /** Default display name. */
  name: string;
  /** Default base URL ('' for custom). */
  baseUrl: string;
  requiresApiKey: boolean;
  /** Runs on the user's machine (no key, no cost). */
  local: boolean;
  /** Where the user can create an API key (null when not applicable). */
  keyUrl: string | null;
  /** Shown before a live model list is fetched. */
  suggestedModels: string[];
}

export const PROVIDER_PRESETS: Record<ProviderPresetId, ProviderPreset> = {
  anthropic: {
    id: 'anthropic',
    kind: 'anthropic',
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
    requiresApiKey: true,
    local: false,
    keyUrl: 'https://console.anthropic.com/settings/keys',
    suggestedModels: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
  },
  openai: {
    id: 'openai',
    kind: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    requiresApiKey: true,
    local: false,
    keyUrl: 'https://platform.openai.com/api-keys',
    suggestedModels: [],
  },
  openrouter: {
    id: 'openrouter',
    kind: 'openai',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    requiresApiKey: true,
    local: false,
    keyUrl: 'https://openrouter.ai/keys',
    suggestedModels: [],
  },
  ollama: {
    id: 'ollama',
    kind: 'ollama',
    name: 'Ollama',
    baseUrl: 'http://localhost:11434',
    requiresApiKey: false,
    local: true,
    keyUrl: null,
    suggestedModels: [],
  },
  lmstudio: {
    id: 'lmstudio',
    kind: 'openai',
    name: 'LM Studio',
    baseUrl: 'http://localhost:1234/v1',
    requiresApiKey: false,
    local: true,
    keyUrl: null,
    suggestedModels: [],
  },
  gemini: {
    id: 'gemini',
    kind: 'openai',
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    requiresApiKey: true,
    local: false,
    keyUrl: 'https://aistudio.google.com/apikey',
    suggestedModels: [],
  },
  groq: {
    id: 'groq',
    kind: 'openai',
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    requiresApiKey: true,
    local: false,
    keyUrl: 'https://console.groq.com/keys',
    suggestedModels: [],
  },
  deepseek: {
    id: 'deepseek',
    kind: 'openai',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    requiresApiKey: true,
    local: false,
    keyUrl: 'https://platform.deepseek.com/api_keys',
    suggestedModels: ['deepseek-chat', 'deepseek-reasoner'],
  },
  mistral: {
    id: 'mistral',
    kind: 'openai',
    name: 'Mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    requiresApiKey: true,
    local: false,
    keyUrl: 'https://console.mistral.ai/api-keys',
    suggestedModels: [],
  },
  xai: {
    id: 'xai',
    kind: 'openai',
    name: 'xAI',
    baseUrl: 'https://api.x.ai/v1',
    requiresApiKey: true,
    local: false,
    keyUrl: 'https://console.x.ai',
    suggestedModels: [],
  },
  custom: {
    id: 'custom',
    kind: 'openai',
    name: 'Custom',
    baseUrl: '',
    requiresApiKey: false,
    local: false,
    keyUrl: null,
    suggestedModels: [],
  },
};

export const PROVIDER_PRESET_IDS = Object.keys(PROVIDER_PRESETS) as ProviderPresetId[];

export function getPreset(id: ProviderPresetId): ProviderPreset {
  return PROVIDER_PRESETS[id];
}
