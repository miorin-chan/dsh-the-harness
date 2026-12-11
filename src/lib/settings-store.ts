/**
 * Persistent runtime settings store (`the_harness_settings` storage domain).
 *
 * Keeps zero `@deepseek-ai/*` runtime imports so `lib/settings-store.js` runs
 * standalone in Node.js and unit tests without bundling host internals.
 *
 * @module @miorin/dsh-the-harness/settings-store
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Domain, DomainFacility, DomainSpec, DomainTableSpec, KvTable } from '@deepseek-ai/dsh-storage-domain'
import {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_PROFILE_IDS,
  MAX_POLL_INTERVAL_MS,
  MIN_POLL_INTERVAL_MS,
  type HarnessCompanionSettings,
  type HarnessCompanionSettingsPatch,
} from './protocol.js'

const SETTINGS_DOMAIN = 'the_harness_settings'
const SETTINGS_KEY = 'overrides'
const PROFILE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const ALLOWED_KEYS = new Set(['reset', 'harnessCommand', 'profileIds', 'wakeBridgeEnabled', 'pollIntervalMs'])

const settingsDomainSpec: DomainSpec = {
  name: SETTINGS_DOMAIN,
  version: 1,
  layout: 'single',
  tables: {
    settings: {
      // `@deepseek-ai/dsh-storage-domain` only invokes `valueSchema.parse(raw)` when hydrating records.
      valueSchema: {
        parse: (raw: unknown) => parseStoredOverrides(raw),
        safeParse: (raw: unknown) => ({ success: true as const, data: parseStoredOverrides(raw) }),
      } as unknown as DomainTableSpec<string, StoredOverrides>['valueSchema'],
    },
  },
}

interface StoredOverrides {
  readonly harnessCommand?: string
  readonly profileIds?: readonly string[]
  readonly wakeBridgeEnabled?: boolean
  readonly pollIntervalMs?: number
}

export class HarnessSettingsValidationError extends Error {
  readonly code = 'invalid-settings'
  constructor(message: string) {
    super(message)
    this.name = 'HarnessSettingsValidationError'
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx])
}

function hasAnyOverride(overrides: StoredOverrides): boolean {
  return (
    overrides.harnessCommand !== undefined
    || overrides.profileIds !== undefined
    || overrides.wakeBridgeEnabled !== undefined
    || overrides.pollIntervalMs !== undefined
  )
}

function normalizeProfileIds(raw: unknown): readonly string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 16) {
    throw new HarnessSettingsValidationError('profileIds must be a non-empty array of up to 16 profile IDs')
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new HarnessSettingsValidationError('every profileId must be a string')
    }
    const trimmed = item.trim()
    if (!PROFILE_ID_PATTERN.test(trimmed)) {
      throw new HarnessSettingsValidationError(`invalid profileId "${trimmed}"`)
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return out
}

function parseStoredOverrides(raw: unknown): StoredOverrides {
  if (!isPlainObject(raw)) return {}
  const harnessCommand = typeof raw.harnessCommand === 'string' && raw.harnessCommand.trim() !== ''
    ? raw.harnessCommand.trim()
    : undefined
  let profileIds: readonly string[] | undefined
  if (Array.isArray(raw.profileIds)) {
    try {
      const normalized = normalizeProfileIds(raw.profileIds)
      if (!sameStringList(normalized, DEFAULT_PROFILE_IDS)) profileIds = normalized
    } catch {
      profileIds = undefined
    }
  }
  const wakeBridgeEnabled = typeof raw.wakeBridgeEnabled === 'boolean' && raw.wakeBridgeEnabled !== true
    ? raw.wakeBridgeEnabled
    : undefined
  const pollIntervalMs = (
    typeof raw.pollIntervalMs === 'number'
    && Number.isSafeInteger(raw.pollIntervalMs)
    && raw.pollIntervalMs >= MIN_POLL_INTERVAL_MS
    && raw.pollIntervalMs <= MAX_POLL_INTERVAL_MS
    && raw.pollIntervalMs !== DEFAULT_POLL_INTERVAL_MS
  ) ? raw.pollIntervalMs : undefined
  return {
    ...harnessCommand === undefined ? {} : { harnessCommand },
    ...profileIds === undefined ? {} : { profileIds },
    ...wakeBridgeEnabled === undefined ? {} : { wakeBridgeEnabled },
    ...pollIntervalMs === undefined ? {} : { pollIntervalMs },
  }
}

export class HarnessSettingsStore {
  private overrides: StoredOverrides = {}
  private readonly listeners = new Set<() => void>()
  private domain: Domain<typeof settingsDomainSpec> | undefined
  private table: KvTable<string, StoredOverrides> | undefined
  private storageFork: { dispose(): Promise<void> } | undefined
  private writeChain: Promise<void> = Promise.resolve()
  private mutatedBeforeStorage = false
  private disposal: Promise<void> | undefined

  constructor(private readonly ctx: Context) {}

  view(): HarnessCompanionSettings {
    return {
      harnessCommand: this.overrides.harnessCommand ?? '',
      profileIds: this.overrides.profileIds ? [...this.overrides.profileIds] : [...DEFAULT_PROFILE_IDS],
      wakeBridgeEnabled: this.overrides.wakeBridgeEnabled ?? true,
      pollIntervalMs: this.overrides.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      hasOverrides: hasAnyOverride(this.overrides),
    }
  }

  harnessCommand(): string {
    return this.overrides.harnessCommand ?? ''
  }

  profileIds(): readonly string[] {
    return this.overrides.profileIds ?? DEFAULT_PROFILE_IDS
  }

  wakeBridgeEnabled(): boolean {
    return this.overrides.wakeBridgeEnabled ?? true
  }

  pollIntervalMs(): number {
    return this.overrides.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async open(): Promise<void> {
    const getService = (this.ctx as { get?: (name: string) => unknown }).get
    const facility = typeof getService === 'function'
      ? getService.call(this.ctx, 'storageDomain') as DomainFacility | undefined
      : undefined
    if (facility !== undefined) {
      await this.attachStorage(facility)
      return
    }
    if (typeof this.ctx.inject === 'function') {
      this.storageFork = this.ctx.inject(['storageDomain'], scope => {
        const detach = async (): Promise<void> => {
          await this.writeChain.catch(() => {})
          const current = this.domain
          this.domain = undefined
          this.table = undefined
          await current?.close().catch(() => {})
        }
        if (typeof scope.effect === 'function') {
          scope.effect(() => {
            void this.attachStorage(scope.storageDomain)
            return detach
          }, 'dsh-the-harness: settings storage')
        } else {
          void this.attachStorage(scope.storageDomain)
        }
      })
    }
  }

  dispose(): Promise<void> {
    this.disposal ??= Promise.resolve().then(async () => {
      await this.writeChain.catch(() => {})
      await this.storageFork?.dispose().catch(() => {})
      this.storageFork = undefined
      const current = this.domain
      this.domain = undefined
      this.table = undefined
      await current?.close().catch(() => {})
      this.listeners.clear()
    })
    return this.disposal
  }

  async applyPatch(raw: unknown): Promise<HarnessCompanionSettings> {
    if (!isPlainObject(raw)) {
      throw new HarnessSettingsValidationError('settings payload must be a JSON object')
    }
    for (const key of Object.keys(raw)) {
      if (!ALLOWED_KEYS.has(key)) {
        throw new HarnessSettingsValidationError(`unrecognized setting field "${key}"`)
      }
    }
    if ('reset' in raw && typeof raw.reset !== 'boolean') {
      throw new HarnessSettingsValidationError('reset must be a boolean')
    }

    const patch = raw as HarnessCompanionSettingsPatch
    const base: StoredOverrides = patch.reset === true ? {} : { ...this.overrides }
    let nextCommand = base.harnessCommand
    let nextProfileIds = base.profileIds
    let nextWakeBridge = base.wakeBridgeEnabled
    let nextPollMs = base.pollIntervalMs

    if ('harnessCommand' in raw) {
      if (raw.harnessCommand === null) {
        nextCommand = undefined
      } else if (typeof raw.harnessCommand === 'string') {
        const trimmed = raw.harnessCommand.trim()
        if (trimmed.length > 512) {
          throw new HarnessSettingsValidationError('harnessCommand is too long (max 512 chars)')
        }
        if (/[\r\n\0]/.test(trimmed)) {
          throw new HarnessSettingsValidationError('harnessCommand must not contain control characters')
        }
        nextCommand = trimmed === '' ? undefined : trimmed
      } else {
        throw new HarnessSettingsValidationError('harnessCommand must be a string or null')
      }
    }

    if ('profileIds' in raw) {
      if (raw.profileIds === null) {
        nextProfileIds = undefined
      } else {
        const normalized = normalizeProfileIds(raw.profileIds)
        nextProfileIds = sameStringList(normalized, DEFAULT_PROFILE_IDS) ? undefined : normalized
      }
    }

    if ('wakeBridgeEnabled' in raw) {
      if (raw.wakeBridgeEnabled === null) {
        nextWakeBridge = undefined
      } else if (typeof raw.wakeBridgeEnabled === 'boolean') {
        nextWakeBridge = raw.wakeBridgeEnabled === true ? undefined : false
      } else {
        throw new HarnessSettingsValidationError('wakeBridgeEnabled must be a boolean or null')
      }
    }

    if ('pollIntervalMs' in raw) {
      if (raw.pollIntervalMs === null) {
        nextPollMs = undefined
      } else if (
        typeof raw.pollIntervalMs === 'number'
        && Number.isSafeInteger(raw.pollIntervalMs)
        && raw.pollIntervalMs >= MIN_POLL_INTERVAL_MS
        && raw.pollIntervalMs <= MAX_POLL_INTERVAL_MS
      ) {
        nextPollMs = raw.pollIntervalMs === DEFAULT_POLL_INTERVAL_MS ? undefined : raw.pollIntervalMs
      } else {
        throw new HarnessSettingsValidationError(
          `pollIntervalMs must be an integer between ${String(MIN_POLL_INTERVAL_MS)} and ${String(MAX_POLL_INTERVAL_MS)} or null`,
        )
      }
    }

    const next: StoredOverrides = {
      ...nextCommand === undefined ? {} : { harnessCommand: nextCommand },
      ...nextProfileIds === undefined ? {} : { profileIds: nextProfileIds },
      ...nextWakeBridge === undefined ? {} : { wakeBridgeEnabled: nextWakeBridge },
      ...nextPollMs === undefined ? {} : { pollIntervalMs: nextPollMs },
    }

    const before = JSON.stringify(this.overrides)
    const after = JSON.stringify(next)
    this.overrides = next
    if (this.table === undefined) {
      this.mutatedBeforeStorage = true
    } else {
      await this.persist(next)
    }
    if (before !== after) {
      this.notify()
    }
    return this.view()
  }

  private async attachStorage(facility: DomainFacility): Promise<void> {
    if (this.disposal !== undefined || this.domain !== undefined) return
    try {
      const domain = await facility.open(settingsDomainSpec)
      if (this.disposal !== undefined) {
        await domain.close().catch(() => {})
        return
      }
      const table = domain.table('settings') as KvTable<string, StoredOverrides>
      this.domain = domain
      this.table = table
      if (this.mutatedBeforeStorage) {
        this.mutatedBeforeStorage = false
        await this.persist(this.overrides)
        return
      }
      const stored = table.get(SETTINGS_KEY)
      const parsed = parseStoredOverrides(stored)
      const before = JSON.stringify(this.overrides)
      this.overrides = parsed
      if (JSON.stringify(parsed) !== before) {
        this.notify()
      }
    } catch (error) {
      this.ctx.logger?.warn?.(
        `dsh-the-harness: failed to attach settings storage: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  private persist(overrides: StoredOverrides): Promise<void> {
    const table = this.table
    if (table === undefined) return Promise.resolve()
    const write = this.writeChain
      .catch(() => {})
      .then(async () => {
        if (hasAnyOverride(overrides)) {
          await table.put(SETTINGS_KEY, structuredClone(overrides))
        } else {
          await table.delete(SETTINGS_KEY)
        }
      })
    this.writeChain = write
    return write
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // Observer errors must not break settings updates.
      }
    }
  }
}
