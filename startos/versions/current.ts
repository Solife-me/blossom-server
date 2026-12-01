import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const current = VersionInfo.of({
  version: '6.5.0:11',
  releaseNotes: {
    en_US:
      'Allow optional Taskify App Store settings to remain blank and preserve protected-upload defaults and reconciliation.',
  },
  migrations: {
    up: async () => {},
    down: IMPOSSIBLE,
  },
})
