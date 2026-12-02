import type { PromptInfo, Settings } from '../../shared/types.ts'

export interface SettingsPayload {
  settings: Settings
  hasKey: boolean
  source: 'env' | 'settings' | 'none'
}

export interface PromptsPayload {
  prompts: PromptInfo[]
}
