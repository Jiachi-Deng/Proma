import { atom } from 'jotai'
import type { HostAppId } from '@proma/shared'

export const hostAppStageAppIdAtom = atom<HostAppId | null>(null)
