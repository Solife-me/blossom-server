import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const current = VersionInfo.of({
  version: '6.5.0:13',
  releaseNotes: {
    en_US:
      'Run Taskify App Store sandbox checkout alongside production with a separate HTTPS origin, isolated test storage, and automatic cleanup.',
  },
  migrations: {
    up: async () => {},
    down: IMPOSSIBLE,
  },
})
