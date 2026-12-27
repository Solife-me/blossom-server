import { appleSandboxPort, parseAppleSandboxOrigin, uiPort } from './utils'
import type {
  StartOSSettings,
  StartOSStorageRule,
} from './fileModels/settings.yaml'

const PASSWORD_ALPHABET =
  'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function booleanOrDefault(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function nonNegativeIntegerOrDefault(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : fallback
}

function positiveIntegerOrDefault(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : fallback
}

function bytesFromMiB(value: unknown, fallbackMiB: number): number {
  return positiveIntegerOrDefault(value, fallbackMiB) * 1024 * 1024
}

function cleanRule(rule: StartOSStorageRule): Record<string, unknown> {
  const type = asString(rule.type) || '*'
  const expiration = asString(rule.expiration) || '1 week'
  const pubkeys = Array.isArray(rule.pubkeys)
    ? rule.pubkeys.map((pubkey) => asString(pubkey)).filter(Boolean)
    : []

  return pubkeys.length > 0
    ? { type, expiration, pubkeys }
    : { type, expiration }
}

export function randomPassword(length = 20): string {
  const bytes = new Uint8Array(length)
  crypto.getRandomValues(bytes)
  return Array.from(
    bytes,
    (byte) => PASSWORD_ALPHABET[byte % PASSWORD_ALPHABET.length],
  ).join('')
}

export function buildBlossomConfig(
  settings: StartOSSettings,
  dashboardGeneratedPassword?: string,
  lnbitsUrl?: string,
) {
  const dashboardEnabled = booleanOrDefault(settings.dashboard.enabled, false)
  const dashboardPassword =
    asString(settings.dashboard.password) ||
    asString(dashboardGeneratedPassword)
  const applePlanId = asString(settings.storage['apple-plan-id'])
  const applePlanBytes = nonNegativeIntegerOrDefault(
    settings.storage['apple-plan-bytes'],
    0,
  )
  const appleGroup = asString(settings.storage['apple-subscription-group'])
  const appleIssuer = asString(settings.storage['apple-issuer-id'])
  const appleKey = asString(settings.storage['apple-key-id'])
  const appleConfigured =
    settings.storage['enable-storage-plans'] &&
    settings.storage['apple-app-id'] > 0 &&
    ((!!applePlanId && applePlanBytes > 0) ||
      (!!appleGroup && !!appleIssuer && !!appleKey))

  return {
    publicDomain: asString(settings.network['public-domain']),
    host: '0.0.0.0',
    port: uiPort,
    database: {
      path: '/data/data/sqlite.db',
    },
    storage: {
      backend: 'local',
      local: {
        dir: '/data/data/blobs',
      },
      rules: settings.storage.rules.map((rule) => cleanRule(rule)),
      removeWhenNoOwners: booleanOrDefault(
        settings.storage['remove-when-no-owners'],
        false,
      ),
    },
    storagePlans: {
      enabled: settings.storage['enable-storage-plans'],
      freeProtectedBytes: settings.storage['protected-per-user-mb'] * 1_000_000,
      freeTotalBytes: settings.storage['total-per-user-mb'] * 1_000_000,
      serverLimitBytes:
        positiveIntegerOrDefault(settings.storage['total-limit-gb'], 500) *
        1_000_000_000,
      ...(settings.storage['enable-storage-plans'] &&
      lnbitsUrl &&
      settings.storage['lnbits-invoice-key']
        ? {
            lnbits: {
              url: lnbitsUrl,
              invoiceKey: settings.storage['lnbits-invoice-key'],
            },
          }
        : {}),
      ...(appleConfigured
        ? {
            apple: {
              appAppleId: settings.storage['apple-app-id'],
              ...(applePlanId
                ? {
                    planId: applePlanId,
                    bytes: applePlanBytes,
                  }
                : {}),
              ...(appleGroup
                ? {
                    subscriptions: {
                      groupId: appleGroup,
                      issuerId: appleIssuer,
                      keyId: appleKey,
                      privateKeyPath: '/data/start9/taskify-app-store-key.p8',
                    },
                  }
                : {}),
              environment: settings.storage['apple-sandbox']
                ? 'Sandbox'
                : 'Production',
              salesEnabled: settings.storage['apple-sales-enabled'],
            },
          }
        : {}),
    },
    upload: {
      enabled: booleanOrDefault(settings.upload.enabled, true),
      requireAuth: booleanOrDefault(settings.upload['require-auth'], true),
      maxSize: bytesFromMiB(settings.upload['max-size-mib'], 2048),
      workers: nonNegativeIntegerOrDefault(settings.upload.workers, 0),
      maxJobsPerWorker: 4,
      throughputWindowMs: 1000,
      requirePubkeyInRule: booleanOrDefault(
        settings.upload['require-pubkey-in-rule'],
        false,
      ),
      blockedPubkeys: settings.upload['blocked-pubkeys']
        .map((pubkey) => asString(pubkey))
        .filter(Boolean),
    },
    mirror: {
      enabled: booleanOrDefault(settings.mirror.enabled, true),
      requireAuth: booleanOrDefault(settings.mirror['require-auth'], true),
      connectTimeout: nonNegativeIntegerOrDefault(
        settings.mirror['connect-timeout-ms'],
        30000,
      ),
      bodyTimeout: nonNegativeIntegerOrDefault(
        settings.mirror['body-timeout-ms'],
        0,
      ),
    },
    delete: {
      requireAuth: true,
    },
    list: {
      enabled: booleanOrDefault(settings.list.enabled, false),
      requireAuth: booleanOrDefault(settings.list['require-auth'], false),
      allowListOthers: booleanOrDefault(
        settings.list['allow-list-others'],
        true,
      ),
    },
    media: {
      enabled: booleanOrDefault(settings.media.enabled, false),
      requireAuth: booleanOrDefault(settings.media['require-auth'], true),
      requirePubkeyInRule: booleanOrDefault(
        settings.media['require-pubkey-in-rule'],
        true,
      ),
      maxSize: bytesFromMiB(settings.media['max-size-mib'], 1024),
      tmpDir: '/data/data/media-tmp',
    },
    landing: {
      enabled: booleanOrDefault(settings.landing.enabled, true),
      title: asString(settings.landing.title) || 'Blossom Server',
      showStats: booleanOrDefault(settings.landing['show-stats'], true),
    },
    dashboard: dashboardEnabled
      ? {
          enabled: true,
          username: asString(settings.dashboard.username) || 'admin',
          password: dashboardPassword,
        }
      : {
          enabled: false,
        },
    report: {
      enabled: booleanOrDefault(settings.report.enabled, true),
    },
    moderation: {
      enabled: booleanOrDefault(settings.moderation.enabled, true),
      scanner: {
        command: '/opt/nsfw/bin/python3',
        args: ['/app/scripts/nsfw_scan.py'],
      },
      threshold:
        typeof settings.moderation.threshold === 'number'
          ? settings.moderation.threshold
          : 0.8,
      scanImages: booleanOrDefault(settings.moderation['scan-images'], true),
      scanVideos: booleanOrDefault(settings.moderation['scan-videos'], true),
      videoFrames: positiveIntegerOrDefault(
        settings.moderation['video-frames'],
        3,
      ),
      maxScanBytes: bytesFromMiB(settings.moderation['max-scan-mib'], 512),
      concurrency: 1,
      pollIntervalMs: 5000,
      timeoutMs: 120000,
      onFlag: booleanOrDefault(settings.moderation['auto-delete'], false)
        ? 'delete'
        : 'quarantine',
    },
    prune: {
      initialDelayMs:
        positiveIntegerOrDefault(settings.prune['initial-delay-seconds'], 60) *
        1000,
      intervalMs:
        positiveIntegerOrDefault(settings.prune['interval-seconds'], 30) * 1000,
      batchSize: positiveIntegerOrDefault(settings.prune['batch-size'], 1000),
    },
  }
}

export function buildAppleSandboxConfig(
  settings: StartOSSettings,
  primaryConfig: ReturnType<typeof buildBlossomConfig>,
) {
  if (!settings.storage['apple-sandbox-enabled']) return
  const sandboxOrigin = parseAppleSandboxOrigin(
    settings.storage['apple-sandbox-origin'],
  )
  const apple = primaryConfig.storagePlans.apple
  if (
    !sandboxOrigin ||
    sandboxOrigin.hostname === primaryConfig.publicDomain.toLowerCase() ||
    !apple ||
    apple.environment !== 'Production'
  ) {
    throw new Error(
      'Taskify Sandbox requires a separate HTTPS origin and a production Apple configuration',
    )
  }

  return {
    publicDomain: sandboxOrigin.host,
    host: '0.0.0.0',
    port: appleSandboxPort,
    database: { path: '/sandbox/state/sqlite.db' },
    storage: {
      backend: 'local',
      local: { dir: '/sandbox/state/blobs' },
      rules: [],
      removeWhenNoOwners: true,
    },
    storagePlans: {
      enabled: true,
      signedRequestOrigin: sandboxOrigin.origin,
      freeProtectedBytes: primaryConfig.storagePlans.freeProtectedBytes,
      freeTotalBytes: primaryConfig.storagePlans.freeTotalBytes,
      serverLimitBytes: 1_000_000_000,
      apple: { ...apple, environment: 'Sandbox', salesEnabled: true },
    },
    upload: {
      enabled: true,
      requireAuth: true,
      maxSize: Math.min(primaryConfig.upload.maxSize, 100 * 1024 * 1024),
      workers: 1,
      maxJobsPerWorker: 1,
    },
    mirror: { enabled: false },
    media: { enabled: false },
    landing: { enabled: false },
    report: { enabled: false },
  }
}
