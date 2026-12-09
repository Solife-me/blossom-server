export const uiPort = 3000
export const appleSandboxPort = 3001

export function parseAppleSandboxOrigin(value: string): URL | undefined {
  if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/?$/i.test(value)) return
  const url = URL.parse(value)
  if (!url || (url.port && Number(url.port) < 1024)) return
  return url
}
