import type { HostAppAdapterType } from '@proma/shared'
import { openDesignAdapter } from './open-design'
import { openScienceAdapter } from './openscience'
import type { HostAppAdapter } from './types'

export function getHostAppAdapter(type: HostAppAdapterType): HostAppAdapter | null {
  switch (type) {
    case 'open-design-sidecars':
      return openDesignAdapter
    case 'openscience-cli':
      return openScienceAdapter
    case 'native-host':
      return null
  }
}

export type { HostAppAdapter, HostAppAdapterContext, HostAppHealthResult, HostAppReadinessEvent } from './types'
