import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const current = VersionInfo.of({
  version: '6.5.0:12',
  releaseNotes: {
    en_US:
      'Automatically continue protection for uploads within a renewed paid storage allowance.',
  },
  migrations: {
    up: async () => {},
    down: IMPOSSIBLE,
  },
})
