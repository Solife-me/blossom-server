import { buildAppleSandboxConfig, buildBlossomConfig } from './blossom-config'
import {
  appleSandboxConfigYaml,
  blossomConfigYaml,
} from './fileModels/blossom-config.yaml'
import { credentialsJson } from './fileModels/credentials.json'
import { settingsDefaults, settingsYaml } from './fileModels/settings.yaml'
import { i18n } from './i18n'
import { sdk } from './sdk'
import { appleSandboxPort, uiPort } from './utils'

export const main = sdk.setupMain(({ effects }) =>
  Promise.resolve(sdk.Daemons.dynamic(effects, buildDaemons)),
)

const buildDaemons: Parameters<typeof sdk.Daemons.dynamic>[1] = async ({
  effects,
}) => {
  const settings =
    (await settingsYaml.read().const(effects)) ?? settingsDefaults
  const generatedPassword =
    (await credentialsJson
      .read((value) => value.dashboardGeneratedPassword)
      .const(effects)) ?? ''

  let lnbitsUrl: string | undefined
  if (
    settings.storage['enable-storage-plans'] &&
    settings.storage['lnbits-invoice-key']
  ) {
    const address = await sdk.host
      .getBridgeAddress(effects, {
        packageId: 'lnbits',
        hostId: 'main',
        internalPort: 5000,
        ssl: false,
      })
      .const()
    if (address) lnbitsUrl = `http://${address}`
    else
      console.warn(
        i18n(
          'LNbits is unavailable. Storage checkout will be disabled until the local service is reachable.',
        ),
      )
  }

  const productionConfig = buildBlossomConfig(
    settings,
    generatedPassword,
    lnbitsUrl,
  )
  const sandboxConfig = buildAppleSandboxConfig(settings, productionConfig)
  await blossomConfigYaml.write(effects, productionConfig, {
    allowWriteAfterConst: true,
  })
  if (sandboxConfig) {
    await appleSandboxConfigYaml.write(effects, sandboxConfig, {
      allowWriteAfterConst: true,
    })
  }

  const daemons = sdk.Daemons.of(effects).addDaemon('primary', {
    uses: productionConfig,
    subcontainer: await sdk.SubContainer.of(
      effects,
      { imageId: 'main' },
      sdk.Mounts.of().mountVolume({
        volume: sdk.volumes.main,
        subpath: null,
        mountpoint: '/data',
        readonly: false,
      }),
      'blossom-server',
    ),
    exec: {
      command: ['/usr/local/bin/docker_entrypoint.sh'],
      sigtermTimeout: 30000,
    },
    ready: {
      display: i18n('Web UI'),
      fn: () =>
        sdk.healthCheck.checkPortListening(effects, uiPort, {
          successMessage: i18n('Blossom Server is listening'),
          errorMessage: i18n('Blossom Server is not listening'),
        }),
      gracePeriod: 30000,
    },
    requires: [],
  })

  const sandboxMount = sdk.Mounts.of().mountVolume({
    volume: sdk.volumes['apple-sandbox'],
    subpath: null,
    mountpoint: '/sandbox',
    readonly: false,
  })

  if (!sandboxConfig) {
    // Dynamic reconciliation stops the old sandbox daemon before running cleanup.
    return daemons.addOneshot('clear-apple-sandbox', {
      subcontainer: await sdk.SubContainer.of(
        effects,
        { imageId: 'main' },
        sandboxMount,
        'blossom-sandbox-cleanup',
      ),
      exec: { command: ['rm', '-rf', '--', '/sandbox/state'] },
      requires: [],
    })
  }

  return daemons.addDaemon('apple-sandbox', {
    uses: sandboxConfig,
    subcontainer: await sdk.SubContainer.of(
      effects,
      { imageId: 'main' },
      sandboxMount.mountVolume({
        volume: sdk.volumes.main,
        subpath: 'start9',
        mountpoint: '/data/start9',
        readonly: true,
      }),
      'blossom-sandbox',
    ),
    exec: {
      command: ['/usr/local/bin/docker_entrypoint.sh', '--apple-sandbox'],
      sigtermTimeout: 30000,
    },
    ready: {
      display: i18n('Taskify Sandbox'),
      fn: () =>
        sdk.healthCheck.checkPortListening(effects, appleSandboxPort, {
          successMessage: i18n('Taskify Sandbox is listening'),
          errorMessage: i18n('Taskify Sandbox is not listening'),
        }),
      gracePeriod: 30000,
    },
    requires: [],
  })
}
