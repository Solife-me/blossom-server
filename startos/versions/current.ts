import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const current = VersionInfo.of({
  version: '6.5.0:8',
  releaseNotes: {
    en_US:
      'Adds optional Taskify App Store purchases for 30 days of prepaid storage, including purchase restoration and shared top-ups with Lightning.',
  },
  migrations: {
    up: async () => {},
    down: IMPOSSIBLE,
  },
})
