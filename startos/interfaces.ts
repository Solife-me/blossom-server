import { i18n } from './i18n'
import { sdk } from './sdk'
import { uiPort } from './utils'

export const setInterfaces = sdk.setupInterfaces(async ({ effects }) => {
  // Keep these IDs stable so StartOS preserves the existing external bridge
  // port used by the operator's Cloudflare tunnel across upgrades.
  const multi = sdk.MultiHost.of(effects, 'ui-multi')
  const origin = await multi.bindPort(uiPort, {
    protocol: 'http',
    preferredExternalPort: 80,
  })

  const landing = sdk.createInterface(effects, {
    name: i18n('Landing Page'),
    id: 'primary',
    description: i18n('The Blossom landing page and HTTP API.'),
    type: 'ui',
    masked: false,
    schemeOverride: null,
    username: null,
    path: '',
    query: {},
  })

  const admin = sdk.createInterface(effects, {
    name: i18n('Admin Dashboard'),
    id: 'admin',
    description: i18n('The Blossom admin dashboard.'),
    type: 'ui',
    masked: false,
    schemeOverride: null,
    username: 'admin',
    path: '/admin',
    query: {},
  })

  return [await origin.export([landing, admin])]
})
