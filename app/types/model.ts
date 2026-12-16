import type { ModelInfo } from '~/lib/modules/llm/types';

export type ProviderInfo = {
  staticModels: ModelInfo[];
  name: string;
  getDynamicModels?: (
    providerName: string,
    apiKeys?: Record<string, string>,
    providerSettings?: IProviderSetting,
    serverEnv?: Record<string, string>,
  ) => Promise<ModelInfo[]>;
  getApiKeyLink?: string;
  labelForGetApiKey?: string;
  icon?: string;
};

export interface IProviderSetting {
  enabled?: boolean;
  baseUrl?: string;

  /** Model auto-selected when this provider is picked in the chat. */
  defaultModel?: string;
  OPENAI_LIKE_API_MODELS?: string;
  DIGITALOCEAN_API_MODELS?: string;
  DIGITALOCEAN_API_BASE_URL?: string;
  OPENCODE_API_MODELS?: string;
  OPENCODE_API_BASE_URL?: string;
}

export type IProviderConfig = ProviderInfo & {
  settings: IProviderSetting;
};
