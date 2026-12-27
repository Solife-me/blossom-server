import { randomPassword } from '../blossom-config'
import { credentialsJson } from '../fileModels/credentials.json'
import {
  settingsDefaults,
  settingsShape,
  settingsYaml,
} from '../fileModels/settings.yaml'
import { i18n } from '../i18n'
import { sdk } from '../sdk'
import { parseAppleSandboxOrigin } from '../utils'

const { InputSpec, List, Value } = sdk

const pubkeyPattern = {
  regex: '^[0-9a-fA-F]{64}$',
  description: i18n('64-character hex pubkey'),
}

const npubOrHexPattern = {
  regex:
    '^(?:[0-9A-Fa-f]{64}|[nN][pP][uU][bB]1[023456789ACDEFGHJKLMNPQRSTUVWXYZacdefghjklmnpqrstuvwxyz]{58})$',
  description: i18n('Npub or 64-character hex pubkey'),
}

const storageRuleSpec = InputSpec.of({
  type: Value.text({
    name: i18n('MIME Pattern'),
    description: i18n('Examples: image/*, video/*, application/json, or *.'),
    required: true,
    default: '*',
    placeholder: 'image/*',
  }),
  expiration: Value.text({
    name: i18n('Expiration'),
    description: i18n(
      'Human-readable retention duration such as 7 days, 1 week, or 1 month.',
    ),
    required: true,
    default: '1 week',
    placeholder: '1 week',
  }),
  pubkeys: Value.list(
    List.text(
      {
        name: i18n('Pubkeys'),
        description: i18n(
          'Optional uploader pubkeys this rule applies to. Leave empty to match any pubkey.',
        ),
        default: [],
      },
      {
        placeholder: i18n('64-character hex pubkey'),
        patterns: [pubkeyPattern],
      },
    ),
  ),
})

export const settingsInputSpec = InputSpec.of({
  network: Value.object(
    {
      name: i18n('Network'),
    },
    InputSpec.of({
      'public-domain': Value.text({
        name: i18n('Public Domain Override'),
        description: i18n(
          'Optional bare hostname used for generated blob URLs and BUD-11 server tag validation.',
        ),
        required: true,
        default: '',
        placeholder: 'blobs.example.com',
        patterns: [
          {
            regex: '^$|^[A-Za-z0-9.-]+$',
            description: 'Must be blank or a bare hostname',
          },
        ],
      }),
    }),
  ),
  storage: Value.object(
    {
      name: i18n('Storage'),
    },
    InputSpec.of({
      'remove-when-no-owners': Value.toggle({
        name: i18n('Delete Unowned Blobs'),
        description: i18n('Delete blobs with no owners during prune cycles.'),
        default: settingsDefaults.storage['remove-when-no-owners'],
      }),
      'total-limit-gb': Value.number({
        name: i18n('Total Storage Cap'),
        description: i18n(
          'Maximum stored blob data across all accounts. One GB is one billion bytes.',
        ),
        required: true,
        default: settingsDefaults.storage['total-limit-gb'],
        min: 1,
        max: 9_000_000,
        integer: true,
        units: 'GB',
      }),
      'enable-storage-plans': Value.toggle({
        name: i18n('Enable Storage Plans'),
        description: i18n(
          'Enable per-account limits, protected storage, and the private storage inventory. Requires authenticated uploads.',
        ),
        default: settingsDefaults.storage['enable-storage-plans'],
      }),
      'protected-per-user-mb': Value.number({
        name: i18n('Protected Storage per User'),
        description: i18n(
          'Free allowance for uploads with renewable protection. It counts toward the total per-user allowance.',
        ),
        required: true,
        default: settingsDefaults.storage['protected-per-user-mb'],
        min: 0,
        max: 9_000_000_000,
        integer: true,
        units: 'MB',
      }),
      'total-per-user-mb': Value.number({
        name: i18n('Total Storage per User'),
        description: i18n(
          'Free allowance for all uploads per Nostr account, including protected uploads. Paid plans and grants add to both allowances.',
        ),
        required: true,
        default: settingsDefaults.storage['total-per-user-mb'],
        min: 1,
        max: 9_000_000_000,
        integer: true,
        units: 'MB',
      }),
      'lnbits-invoice-key': Value.text({
        name: i18n('LNbits Invoice Key'),
        description: i18n(
          'Invoice key from a dedicated wallet in the local LNbits service. Leave blank to disable checkout.',
        ),
        required: true,
        default: '',
        masked: true,
        patterns: [
          {
            regex: '^$|^[0-9a-fA-F]{32}$',
            description: i18n(
              'Enter a 32-character invoice key or leave blank.',
            ),
          },
        ],
      }),
      'apple-app-id': Value.number({
        name: i18n('Taskify App Store App ID'),
        description: i18n(
          'Numeric Apple ID from App Store Connect. Zero leaves Apple purchases unconfigured.',
        ),
        required: false,
        default: 0,
        min: 0,
        integer: true,
      }),
      'apple-plan-id': Value.text({
        name: i18n('Taskify App Store Storage Plan ID'),
        description: i18n('ID of an existing plan in Blossom Admin.'),
        required: false,
        default: '',
        patterns: [
          {
            regex:
              '^(?:legacy-[1-9][0-9]{0,15}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$',
            description: i18n(
              'Enter a Blossom storage plan ID or leave blank when Apple purchases are unconfigured.',
            ),
          },
        ],
      }),
      'apple-plan-bytes': Value.number({
        name: i18n('Taskify App Store Storage Plan Bytes'),
        description: i18n(
          'Exact byte amount from the mapped plan. Use zero when Apple purchases are unconfigured.',
        ),
        required: false,
        default: 0,
        min: 0,
        integer: true,
      }),
      'apple-subscription-group': Value.text({
        name: i18n('Taskify App Store Subscription Group ID'),
        description: i18n(
          'Enter the numeric group ID from App Store Connect. Leave blank to keep recurring subscriptions unconfigured.',
        ),
        required: false,
        default: '',
      }),
      'apple-issuer-id': Value.text({
        name: i18n('App Store Server API Issuer ID'),
        description: i18n(
          'Issuer UUID for the server-side In-App Purchase API key.',
        ),
        required: false,
        default: '',
      }),
      'apple-key-id': Value.text({
        name: i18n('App Store Server API Key ID'),
        description: i18n(
          'Key ID for the private key file at /data/start9/taskify-app-store-key.p8.',
        ),
        required: false,
        default: '',
      }),
      'apple-sales-enabled': Value.toggle({
        name: i18n('Enable New Taskify App Store Sales'),
        description: i18n(
          'Turn off to pause new sales while keeping purchase activation, restoration, and refunds available.',
        ),
        default: false,
      }),
      'apple-sandbox-enabled': Value.toggle({
        name: i18n('Enable Taskify App Store Sandbox Server'),
        description: i18n(
          'Run test checkout alongside production. Sandbox data is erased every 30 days and when you turn this off.',
        ),
        default: false,
      }),
      'apple-sandbox-origin': Value.text({
        name: i18n('Taskify App Store Sandbox URL'),
        description: i18n(
          'HTTPS origin for the sandbox API. Route this hostname to the Taskify Sandbox interface.',
        ),
        placeholder: 'https://blossom-sandbox.example.com',
        required: false,
        default: '',
      }),
      'apple-sandbox': Value.toggle({
        name: i18n('Legacy Standalone App Store Sandbox'),
        description: i18n(
          'Keep this enabled on existing standalone sandbox installations to retain access to their test data.',
        ),
        default: false,
      }),
      rules: Value.list(
        List.obj(
          {
            name: i18n('Storage Rules'),
            description: i18n(
              'Ordered retention rules. The first matching rule wins. Leave empty to accept any MIME type with no expiry.',
            ),
          },
          {
            spec: storageRuleSpec,
            displayAs: '{{type}} - {{expiration}}',
            uniqueBy: null,
          },
        ),
      ),
    }),
  ),
  upload: Value.object(
    {
      name: i18n('Upload'),
    },
    InputSpec.of({
      enabled: Value.toggle({
        name: i18n('Enable Upload'),
        description: i18n('Enable the PUT /upload endpoint.'),
        default: settingsDefaults.upload.enabled,
      }),
      'require-auth': Value.toggle({
        name: i18n('Require Auth'),
        description: i18n('Require a BUD-11 Nostr auth event.'),
        default: settingsDefaults.upload['require-auth'],
      }),
      'max-size-mib': Value.number({
        name: i18n('Max Upload Size'),
        description: i18n('Maximum upload size in mebibytes.'),
        required: true,
        default: settingsDefaults.upload['max-size-mib'],
        min: 1,
        max: 65536,
        integer: true,
        units: 'MiB',
      }),
      workers: Value.number({
        name: i18n('Upload Workers'),
        description: i18n(
          'Number of upload worker threads. Set to 0 to use one worker per CPU core.',
        ),
        required: true,
        default: settingsDefaults.upload.workers,
        min: 0,
        max: 128,
        integer: true,
      }),
      'require-pubkey-in-rule': Value.toggle({
        name: i18n('Require Pubkey Match'),
        description: i18n(
          'Reject uploads unless the uploader pubkey appears in at least one storage rule.',
        ),
        default: settingsDefaults.upload['require-pubkey-in-rule'],
      }),
      'blocked-pubkeys': Value.list(
        List.text(
          {
            name: i18n('Blocked Pubkeys'),
            description: i18n(
              'Reject these accounts before upload, mirror fetch, or media processing. Reads and owner deletes remain available.',
            ),
            default: settingsDefaults.upload['blocked-pubkeys'],
          },
          {
            placeholder: i18n('Npub or 64-character hex pubkey'),
            patterns: [npubOrHexPattern],
          },
        ),
      ),
    }),
  ),
  mirror: Value.object(
    {
      name: i18n('Mirror'),
    },
    InputSpec.of({
      enabled: Value.toggle({
        name: i18n('Enable Mirror'),
        description: i18n('Enable the PUT /mirror endpoint.'),
        default: settingsDefaults.mirror.enabled,
      }),
      'require-auth': Value.toggle({
        name: i18n('Require Auth'),
        description: i18n('Require a BUD-11 Nostr auth event.'),
        default: settingsDefaults.mirror['require-auth'],
      }),
      'connect-timeout-ms': Value.number({
        name: i18n('Connect Timeout'),
        description: i18n(
          'Timeout in milliseconds to connect to the origin and receive response headers. Set to 0 for no timeout.',
        ),
        required: true,
        default: settingsDefaults.mirror['connect-timeout-ms'],
        min: 0,
        max: 3600000,
        integer: true,
        units: 'ms',
      }),
      'body-timeout-ms': Value.number({
        name: i18n('Body Timeout'),
        description: i18n(
          'Timeout in milliseconds for the full origin body transfer. Set to 0 for no timeout.',
        ),
        required: true,
        default: settingsDefaults.mirror['body-timeout-ms'],
        min: 0,
        max: 3600000,
        integer: true,
        units: 'ms',
      }),
    }),
  ),
  list: Value.object(
    {
      name: i18n('List'),
    },
    InputSpec.of({
      enabled: Value.toggle({
        name: i18n('Enable List'),
        description: i18n('Enable the optional GET /list/:pubkey endpoint.'),
        default: settingsDefaults.list.enabled,
      }),
      'require-auth': Value.toggle({
        name: i18n('Require Auth'),
        description: i18n('Require a BUD-11 Nostr auth event.'),
        default: settingsDefaults.list['require-auth'],
      }),
      'allow-list-others': Value.toggle({
        name: i18n('Allow Listing Others'),
        description: i18n(
          'Allow an authenticated user to list blobs for a different pubkey.',
        ),
        default: settingsDefaults.list['allow-list-others'],
      }),
    }),
  ),
  media: Value.object(
    {
      name: i18n('Media'),
    },
    InputSpec.of({
      enabled: Value.toggle({
        name: i18n('Enable Media'),
        description: i18n('Enable the PUT /media endpoint.'),
        default: settingsDefaults.media.enabled,
      }),
      'require-auth': Value.toggle({
        name: i18n('Require Auth'),
        description: i18n('Require a BUD-11 Nostr auth event.'),
        default: settingsDefaults.media['require-auth'],
      }),
      'require-pubkey-in-rule': Value.toggle({
        name: i18n('Require Pubkey Match'),
        description: i18n(
          'Require the uploader pubkey to appear in a matching storage rule. Keep enabled to prevent unrestricted media processing.',
        ),
        default: settingsDefaults.media['require-pubkey-in-rule'],
      }),
      'max-size-mib': Value.number({
        name: i18n('Max Media Size'),
        description: i18n('Maximum media upload size in mebibytes.'),
        required: true,
        default: settingsDefaults.media['max-size-mib'],
        min: 1,
        max: 65536,
        integer: true,
        units: 'MiB',
      }),
    }),
  ),
  landing: Value.object(
    {
      name: i18n('Landing'),
    },
    InputSpec.of({
      enabled: Value.toggle({
        name: i18n('Enable Landing Page'),
        description: i18n('Enable the server-rendered landing page.'),
        default: settingsDefaults.landing.enabled,
      }),
      title: Value.text({
        name: i18n('Landing Title'),
        description: i18n('Page title displayed on the landing page.'),
        required: true,
        default: settingsDefaults.landing.title,
        placeholder: 'Blossom Server',
      }),
      'show-stats': Value.toggle({
        name: i18n('Show Server Stats'),
        description: i18n(
          'Show blob count, storage usage, and 24-hour uploads.',
        ),
        default: settingsDefaults.landing['show-stats'],
      }),
    }),
  ),
  dashboard: Value.object(
    {
      name: i18n('Dashboard'),
    },
    InputSpec.of({
      enabled: Value.toggle({
        name: i18n('Enable Dashboard'),
        description: i18n(
          'Enable the /admin dashboard protected by HTTP Basic Auth.',
        ),
        default: settingsDefaults.dashboard.enabled,
      }),
      username: Value.text({
        name: i18n('Dashboard Username'),
        description: i18n('HTTP Basic Auth username for the dashboard.'),
        required: true,
        default: settingsDefaults.dashboard.username,
        placeholder: 'admin',
      }),
      password: Value.text({
        name: i18n('Dashboard Password'),
        description: i18n(
          'Leave blank to let StartOS generate and persist a password.',
        ),
        required: true,
        default: settingsDefaults.dashboard.password,
        masked: true,
        placeholder: 'Generated if blank',
      }),
    }),
  ),
  report: Value.object(
    {
      name: i18n('Reports'),
    },
    InputSpec.of({
      enabled: Value.toggle({
        name: i18n('Enable Reports'),
        description: i18n('Enable the BUD-09 report endpoint.'),
        default: settingsDefaults.report.enabled,
      }),
    }),
  ),
  moderation: Value.object(
    {
      name: i18n('Moderation'),
    },
    InputSpec.of({
      enabled: Value.toggle({
        name: i18n('Enable Moderation'),
        description: i18n(
          'Scan public, unencrypted images and videos in the background after upload. Encrypted and non-media blobs pass through without scanning.',
        ),
        default: settingsDefaults.moderation.enabled,
      }),
      threshold: Value.number({
        name: i18n('Explicit Content Threshold'),
        description: i18n(
          'Quarantine or delete public media when the local scanner score reaches this value from 0 to 1. Higher values reduce false positives.',
        ),
        required: true,
        default: settingsDefaults.moderation.threshold,
        min: 0,
        max: 1,
        integer: false,
      }),
      'scan-images': Value.toggle({
        name: i18n('Scan Images'),
        description: i18n('Scan blobs stored with an image content type.'),
        default: settingsDefaults.moderation['scan-images'],
      }),
      'scan-videos': Value.toggle({
        name: i18n('Scan Videos'),
        description: i18n(
          'Extract representative frames from videos stored with a video content type and scan each frame locally.',
        ),
        default: settingsDefaults.moderation['scan-videos'],
      }),
      'video-frames': Value.number({
        name: i18n('Video Frames'),
        description: i18n(
          'Number of evenly spaced representative frames to scan from each video.',
        ),
        required: true,
        default: settingsDefaults.moderation['video-frames'],
        min: 1,
        max: 30,
        integer: true,
      }),
      'max-scan-mib': Value.number({
        name: i18n('Maximum Scan Size'),
        description: i18n(
          'Public media larger than this is skipped by background moderation to bound CPU and temporary storage use.',
        ),
        required: true,
        default: settingsDefaults.moderation['max-scan-mib'],
        min: 1,
        max: 65536,
        integer: true,
        units: 'MiB',
      }),
      'auto-delete': Value.toggle({
        name: i18n('Auto-delete Flagged Media'),
        description: i18n(
          'Delete matching media automatically. Leave disabled to quarantine it for admin review, which hides public access without permanently deleting the file.',
        ),
        default: settingsDefaults.moderation['auto-delete'],
      }),
    }),
  ),
  prune: Value.object(
    {
      name: i18n('Prune Loop'),
    },
    InputSpec.of({
      'initial-delay-seconds': Value.number({
        name: i18n('Initial Delay'),
        description: i18n(
          'Delay in seconds before the first prune run after startup.',
        ),
        required: true,
        default: settingsDefaults.prune['initial-delay-seconds'],
        min: 1,
        max: 86400,
        integer: true,
        units: 'seconds',
      }),
      'interval-seconds': Value.number({
        name: i18n('Interval'),
        description: i18n('Minimum number of seconds between prune runs.'),
        required: true,
        default: settingsDefaults.prune['interval-seconds'],
        min: 1,
        max: 86400,
        integer: true,
        units: 'seconds',
      }),
      'batch-size': Value.number({
        name: i18n('Batch Size'),
        description: i18n(
          'Maximum blobs examined per rule during each prune cycle.',
        ),
        required: true,
        default: settingsDefaults.prune['batch-size'],
        min: 1,
        max: 100000,
        integer: true,
      }),
    }),
  ),
})

export const configure = sdk.Action.withInput(
  'configure',
  {
    name: i18n('Configure Blossom Server'),
    description: i18n(
      'Update upload, retention, moderation, endpoint, landing page, and dashboard settings.',
    ),
    warning: null,
    allowedStatuses: 'any',
    group: null,
    visibility: 'enabled',
  },
  settingsInputSpec,
  async () => (await settingsYaml.read().once()) ?? settingsDefaults,
  async ({ effects, input }) => {
    const settings = settingsShape.parse(input)
    if (
      settings.storage['protected-per-user-mb'] >
      settings.storage['total-per-user-mb']
    ) {
      throw new Error(
        i18n(
          'Protected storage per user must fit within the total per-user storage limit.',
        ),
      )
    }
    if (
      settings.storage['enable-storage-plans'] &&
      [settings.upload, settings.mirror, settings.media].some(
        (route) => route.enabled && !route['require-auth'],
      )
    ) {
      throw new Error(
        i18n(
          'Turn on authentication for each enabled upload, mirror, and media endpoint before enabling storage plans.',
        ),
      )
    }

    const storage = settings.storage
    const pilotPlan = storage['apple-plan-id'].trim()
    const pilotBytes = storage['apple-plan-bytes']
    const group = storage['apple-subscription-group'].trim()
    const issuer = storage['apple-issuer-id'].trim()
    const key = storage['apple-key-id'].trim()
    const pilotPartial = !!pilotPlan || pilotBytes > 0
    const subscriptionPartial = !!group || !!issuer || !!key
    const applePurchaseConfigured = !!pilotPlan || !!group
    const appleFeatureEnabled =
      storage['apple-sales-enabled'] ||
      storage['apple-sandbox'] ||
      storage['apple-sandbox-enabled']

    if (storage['apple-sandbox-enabled']) {
      if (storage['apple-sandbox']) {
        throw new Error(
          i18n(
            'The Taskify Sandbox Server requires a production primary instance.',
          ),
        )
      }
      const sandboxOrigin = parseAppleSandboxOrigin(
        storage['apple-sandbox-origin'].trim(),
      )
      if (
        !sandboxOrigin ||
        sandboxOrigin.hostname ===
          settings.network['public-domain'].trim().toLowerCase()
      ) {
        throw new Error(
          i18n('Enter a separate HTTPS origin for the Taskify Sandbox Server.'),
        )
      }
      storage['apple-sandbox-origin'] = sandboxOrigin.origin
    }

    if (pilotPartial && (!pilotPlan || pilotBytes <= 0)) {
      throw new Error(
        i18n('Enter both the Taskify pilot plan ID and its byte amount.'),
      )
    }
    if (
      subscriptionPartial &&
      (!/^\d{1,32}$/.test(group) ||
        !/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(
          issuer,
        ) ||
        !/^[A-Z0-9]{10}$/.test(key))
    ) {
      throw new Error(
        i18n(
          'Enter a valid subscription group ID, issuer UUID, and App Store Server API key ID.',
        ),
      )
    }
    if (
      (applePurchaseConfigured || appleFeatureEnabled) &&
      (!storage['enable-storage-plans'] ||
        storage['apple-app-id'] === 0 ||
        !applePurchaseConfigured)
    ) {
      throw new Error(
        i18n(
          'Enable storage plans and enter the Taskify app ID and either a pilot plan or a subscription group.',
        ),
      )
    }

    const currentGenerated =
      (await credentialsJson
        .read((value) => value.dashboardGeneratedPassword)
        .once()) ?? ''
    const explicitPassword = settings.dashboard.password.trim()
    const generatedPassword =
      settings.dashboard.enabled && !explicitPassword
        ? currentGenerated || randomPassword()
        : ''

    await credentialsJson.merge(effects, {
      dashboardGeneratedPassword: generatedPassword,
    })
    await settingsYaml.write(effects, settings)

    return {
      version: '1',
      title: i18n('Configuration Saved'),
      message: i18n('Blossom Server will apply the updated settings.'),
      result: settings.dashboard.enabled
        ? {
            type: 'group',
            value: [
              {
                type: 'single',
                name: i18n('Username'),
                description: null,
                value: settings.dashboard.username,
                masked: false,
                copyable: true,
                qr: false,
                launchable: false,
              },
              {
                type: 'single',
                name: i18n('Password'),
                description: null,
                value: explicitPassword || generatedPassword,
                masked: true,
                copyable: true,
                qr: false,
                launchable: false,
              },
            ],
          }
        : null,
    }
  },
)
