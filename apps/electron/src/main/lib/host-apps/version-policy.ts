import type { HostAppReleaseChannel } from '@proma/shared'

interface ParsedHostAppVersion {
  major: number
  minor: number
  patch: number
}

const HOST_APP_VERSION_PATTERN = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?$/

export function isHostAppCatalogVersionNewer(
  catalogVersion?: string,
  installedVersion?: string,
  options: {
    catalogChannel?: HostAppReleaseChannel
    installedChannel?: HostAppReleaseChannel
  } = {},
): boolean {
  if (options.catalogChannel && options.installedChannel && options.catalogChannel !== options.installedChannel) {
    return false
  }

  const catalog = parseHostAppVersion(catalogVersion)
  const installed = parseHostAppVersion(installedVersion)
  if (!catalog || !installed) return false

  if (catalog.major !== installed.major) return catalog.major > installed.major
  if (catalog.minor !== installed.minor) return catalog.minor > installed.minor
  return catalog.patch > installed.patch
}

function parseHostAppVersion(version?: string): ParsedHostAppVersion | null {
  if (!version) return null
  const match = HOST_APP_VERSION_PATTERN.exec(version)
  if (!match) return null

  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3] ?? '0')
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }

  return { major, minor, patch }
}
