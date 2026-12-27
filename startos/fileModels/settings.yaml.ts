import { FileHelper, z } from '@start9labs/start-sdk'
import { sdk } from '../sdk'

export const DEFAULT_STORAGE_RULES = [
  { type: 'image/*', expiration: '1 month', pubkeys: [] },
  { type: 'video/*', expiration: '1 week', pubkeys: [] },
  { type: '*', expiration: '1 week', pubkeys: [] },
]

const storageRuleShape = z.looseObject({
  type: z.string().catch('*'),
  expiration: z.string().catch('1 week'),
  pubkeys: z.array(z.string()).catch([]),
})

export const settingsDefaults = {
  network: {
    'public-domain': '',
  },
  storage: {
    'remove-when-no-owners': false,
    'total-limit-gb': 500,
    'protected-per-user-mb': 100,
    'total-per-user-mb': 500,
    'enable-storage-plans': false,
    'lnbits-invoice-key': '',
    'apple-app-id': 0,
    'apple-plan-id': '',
    'apple-plan-bytes': 0,
    'apple-sales-enabled': false,
    'apple-sandbox': false,
    'apple-sandbox-enabled': false,
    'apple-sandbox-origin': '',
    'apple-subscription-group': '',
    'apple-issuer-id': '',
    'apple-key-id': '',
    rules: DEFAULT_STORAGE_RULES,
  },
  upload: {
    enabled: true,
    'require-auth': true,
    'max-size-mib': 2048,
    workers: 0,
    'require-pubkey-in-rule': false,
    'blocked-pubkeys': [],
  },
  mirror: {
    enabled: true,
    'require-auth': true,
    'connect-timeout-ms': 30000,
    'body-timeout-ms': 0,
  },
  list: {
    enabled: false,
    'require-auth': false,
    'allow-list-others': true,
  },
  media: {
    enabled: false,
    'require-auth': true,
    'require-pubkey-in-rule': true,
    'max-size-mib': 1024,
  },
  landing: {
    enabled: true,
    title: 'Blossom Server',
    'show-stats': true,
  },
  dashboard: {
    enabled: false,
    username: 'admin',
    password: '',
  },
  report: {
    enabled: true,
  },
  moderation: {
    enabled: true,
    threshold: 0.8,
    'scan-images': true,
    'scan-videos': true,
    'video-frames': 3,
    'max-scan-mib': 512,
    'auto-delete': false,
  },
  prune: {
    'initial-delay-seconds': 60,
    'interval-seconds': 30,
    'batch-size': 1000,
  },
}

export const settingsShape = z.looseObject({
  network: z
    .looseObject({
      'public-domain': z
        .string()
        .catch(settingsDefaults.network['public-domain']),
    })
    .catch(settingsDefaults.network),
  storage: z
    .looseObject({
      'remove-when-no-owners': z
        .boolean()
        .catch(settingsDefaults.storage['remove-when-no-owners']),
      'total-limit-gb': z
        .number()
        .int()
        .min(1)
        .max(9_000_000)
        .catch(settingsDefaults.storage['total-limit-gb']),
      'protected-per-user-mb': z
        .number()
        .int()
        .min(0)
        .max(9_000_000_000)
        .catch(settingsDefaults.storage['protected-per-user-mb']),
      'total-per-user-mb': z
        .number()
        .int()
        .min(1)
        .max(9_000_000_000)
        .catch(settingsDefaults.storage['total-per-user-mb']),
      'enable-storage-plans': z
        .boolean()
        .catch(settingsDefaults.storage['enable-storage-plans']),
      'lnbits-invoice-key': z.string().catch(''),
      'apple-app-id': z.number().int().min(0).catch(0),
      'apple-plan-id': z.string().catch(''),
      'apple-plan-bytes': z.number().int().min(0).catch(0),
      'apple-sales-enabled': z.boolean().catch(false),
      'apple-sandbox': z.boolean().catch(false),
      'apple-sandbox-enabled': z.boolean().catch(false),
      'apple-sandbox-origin': z.string().catch(''),
      'apple-subscription-group': z.string().catch(''),
      'apple-issuer-id': z.string().catch(''),
      'apple-key-id': z.string().catch(''),
      rules: z.array(storageRuleShape).catch(settingsDefaults.storage.rules),
    })
    .catch(settingsDefaults.storage),
  upload: z
    .looseObject({
      enabled: z.boolean().catch(settingsDefaults.upload.enabled),
      'require-auth': z
        .boolean()
        .catch(settingsDefaults.upload['require-auth']),
      'max-size-mib': z
        .number()
        .int()
        .positive()
        .catch(settingsDefaults.upload['max-size-mib']),
      workers: z.number().int().min(0).catch(settingsDefaults.upload.workers),
      'require-pubkey-in-rule': z
        .boolean()
        .catch(settingsDefaults.upload['require-pubkey-in-rule']),
      'blocked-pubkeys': z
        .array(z.string())
        .catch(settingsDefaults.upload['blocked-pubkeys']),
    })
    .catch(settingsDefaults.upload),
  mirror: z
    .looseObject({
      enabled: z.boolean().catch(settingsDefaults.mirror.enabled),
      'require-auth': z
        .boolean()
        .catch(settingsDefaults.mirror['require-auth']),
      'connect-timeout-ms': z
        .number()
        .int()
        .min(0)
        .catch(settingsDefaults.mirror['connect-timeout-ms']),
      'body-timeout-ms': z
        .number()
        .int()
        .min(0)
        .catch(settingsDefaults.mirror['body-timeout-ms']),
    })
    .catch(settingsDefaults.mirror),
  list: z
    .looseObject({
      enabled: z.boolean().catch(settingsDefaults.list.enabled),
      'require-auth': z.boolean().catch(settingsDefaults.list['require-auth']),
      'allow-list-others': z
        .boolean()
        .catch(settingsDefaults.list['allow-list-others']),
    })
    .catch(settingsDefaults.list),
  media: z
    .looseObject({
      enabled: z.boolean().catch(settingsDefaults.media.enabled),
      'require-auth': z.boolean().catch(settingsDefaults.media['require-auth']),
      'require-pubkey-in-rule': z
        .boolean()
        .catch(settingsDefaults.media['require-pubkey-in-rule']),
      'max-size-mib': z
        .number()
        .int()
        .positive()
        .catch(settingsDefaults.media['max-size-mib']),
    })
    .catch(settingsDefaults.media),
  landing: z
    .looseObject({
      enabled: z.boolean().catch(settingsDefaults.landing.enabled),
      title: z.string().catch(settingsDefaults.landing.title),
      'show-stats': z.boolean().catch(settingsDefaults.landing['show-stats']),
    })
    .catch(settingsDefaults.landing),
  dashboard: z
    .looseObject({
      enabled: z.boolean().catch(settingsDefaults.dashboard.enabled),
      username: z.string().catch(settingsDefaults.dashboard.username),
      password: z.string().catch(settingsDefaults.dashboard.password),
    })
    .catch(settingsDefaults.dashboard),
  report: z
    .looseObject({
      enabled: z.boolean().catch(settingsDefaults.report.enabled),
    })
    .catch(settingsDefaults.report),
  moderation: z
    .looseObject({
      enabled: z.boolean().catch(settingsDefaults.moderation.enabled),
      threshold: z
        .number()
        .min(0)
        .max(1)
        .catch(settingsDefaults.moderation.threshold),
      'scan-images': z
        .boolean()
        .catch(settingsDefaults.moderation['scan-images']),
      'scan-videos': z
        .boolean()
        .catch(settingsDefaults.moderation['scan-videos']),
      'video-frames': z
        .number()
        .int()
        .min(1)
        .max(30)
        .catch(settingsDefaults.moderation['video-frames']),
      'max-scan-mib': z
        .number()
        .int()
        .positive()
        .catch(settingsDefaults.moderation['max-scan-mib']),
      'auto-delete': z
        .boolean()
        .catch(settingsDefaults.moderation['auto-delete']),
    })
    .catch(settingsDefaults.moderation),
  prune: z
    .looseObject({
      'initial-delay-seconds': z
        .number()
        .int()
        .positive()
        .catch(settingsDefaults.prune['initial-delay-seconds']),
      'interval-seconds': z
        .number()
        .int()
        .positive()
        .catch(settingsDefaults.prune['interval-seconds']),
      'batch-size': z
        .number()
        .int()
        .positive()
        .catch(settingsDefaults.prune['batch-size']),
    })
    .catch(settingsDefaults.prune),
})

export type StartOSSettings = z.infer<typeof settingsShape>
export type StartOSStorageRule = StartOSSettings['storage']['rules'][number]

export const settingsYaml = FileHelper.yaml(
  { base: sdk.volumes.main, subpath: 'start9/settings.yaml' },
  settingsShape,
)
