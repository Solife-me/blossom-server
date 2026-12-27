import { i18n } from './i18n'
import { settingsYaml } from './fileModels/settings.yaml'
import { sdk } from './sdk'

export const dependencies = sdk.Dependencies.of().addDependency(
  sdk.Dependency.optional('lnbits', {
    description: i18n('Local Lightning invoices for storage checkout.'),
    metadata: {
      title: 'LNbits',
      icon: 'https://raw.githubusercontent.com/Start9Labs/lnbits-startos/master/icon.svg',
    },
    versionRange: '>=1.5.6:0',
    kind: 'exists',
    enabled: async ({ effects }) =>
      (await settingsYaml
        .read(({ storage }) =>
          Boolean(
            storage['enable-storage-plans'] && storage['lnbits-invoice-key'],
          ),
        )
        .const(effects)) === true,
  }),
)
