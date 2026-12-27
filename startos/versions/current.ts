import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const current = VersionInfo.of({
  version: '6.5.2:0',
  releaseNotes: {
    en_US:
      'Updates Blossom to 6.5.2 with safer ownership checks, upload deadlines, improved pruning and the new admin console. Preserves paid storage protection, Taskify subscriptions and sandbox checkout. Find scanner reviews under Media scanner. Requires StartOS 0.4.3 or newer.',
  },
  migrations: {
    up: async () => {},
    down: IMPOSSIBLE,
  },
})
