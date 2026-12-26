/**
 * Detail-page settings panel (`plugins.bundle.config`) for `@miorin/dsh-the-harness`.
 *
 * Built with `@miorin/dsh-plugin-knobs-ui` and `@deepseek-ai/dsh-client-ui-primitives`,
 * backed by `GET` / `POST /api/the-harness/settings` and `GET /api/the-harness/status`.
 *
 * @module @miorin/dsh-the-harness/client/settings
 */

import { useEffect, useId, useState } from 'react'
import {
  Button,
  IconRefreshOutlineRegular,
  Input,
  StateDot,
  Switch,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  KNOBS_INPUT_GROUP_CLASS,
  KNOBS_RESET_BUTTON_CLASS,
  KnobRow,
  KnobsPanel,
} from '@miorin/dsh-plugin-knobs-ui'
import { requestJsonResult } from '@miorin/dsh-http-bridge/client'
import {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_PROFILE_IDS,
  HARNESS_SETTINGS_PATH,
  HARNESS_STATUS_PATH,
  type HarnessCompanionSettings,
  type HarnessCompanionSettingsPatch,
  type HarnessHostStatus,
} from '../lib/protocol.js'
import type { SETTINGS_NS } from './locales.js'

const DEFAULT_SETTINGS: HarnessCompanionSettings = {
  harnessCommand: '',
  profileIds: DEFAULT_PROFILE_IDS,
  wakeBridgeEnabled: true,
  pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
  hasOverrides: false,
}

type SettingsProps = PluginConfigViewProps & PropsLocale<typeof SETTINGS_NS>

export function HarnessSettingsPanel({ view, t }: SettingsProps) {
  const commandInputId = useId()
  const profilesInputId = useId()
  const pollInputId = useId()

  const [settings, setSettings] = useState<HarnessCompanionSettings>(DEFAULT_SETTINGS)
  const [status, setStatus] = useState<HarnessHostStatus | undefined>(undefined)
  const [commandDraft, setCommandDraft] = useState('')
  const [profilesDraft, setProfilesDraft] = useState(DEFAULT_PROFILE_IDS.join(', '))
  const [pollDraft, setPollDraft] = useState(String(DEFAULT_POLL_INTERVAL_MS))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (view !== 'page') return
    const controller = new AbortController()
    void (async () => {
      try {
        const [setRes, statRes] = await Promise.all([
          requestJsonResult(HARNESS_SETTINGS_PATH, { method: 'GET', headers: { Accept: 'application/json' }, signal: controller.signal }),
          requestJsonResult(HARNESS_STATUS_PATH, { method: 'GET', headers: { Accept: 'application/json' }, signal: controller.signal }),
        ])
        if (setRes.ok) {
          const data = setRes.data as { ok?: boolean; settings?: HarnessCompanionSettings } | undefined
          if (data?.ok && data.settings) {
            setSettings(data.settings)
            setCommandDraft(data.settings.harnessCommand)
            setProfilesDraft(data.settings.profileIds.join(', '))
            setPollDraft(String(data.settings.pollIntervalMs))
          }
        }
        if (statRes.ok) {
          const data = statRes.data as { ok?: boolean; status?: HarnessHostStatus } | undefined
          if (data?.ok && data.status) setStatus(data.status)
        }
      } catch {
        // Ignore abort / offline error on unmount.
      }
    })()
    return () => { controller.abort() }
  }, [view])

  if (view !== 'page') return null

  const applyPatch = async (patch: HarnessCompanionSettingsPatch): Promise<void> => {
    setSaving(true)
    setError(undefined)
    try {
      const res = await requestJsonResult(HARNESS_SETTINGS_PATH, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        json: patch,
      })
      const data = res.data as {
        ok?: boolean
        settings?: HarnessCompanionSettings
        error?: { message?: string }
      } | undefined
      if (!res.ok || !data?.ok || !data.settings) {
        setError(data?.error?.message ?? t('saveError'))
        return
      }
      setSettings(data.settings)
      setCommandDraft(data.settings.harnessCommand)
      setProfilesDraft(data.settings.profileIds.join(', '))
      setPollDraft(String(data.settings.pollIntervalMs))
    } catch (err) {
      setError(err instanceof Error ? err.message : t('saveError'))
    } finally {
      setSaving(false)
    }
  }

  const commitProfiles = (): void => {
    const ids = profilesDraft.split(',').map(s => s.trim()).filter(Boolean)
    void applyPatch({ profileIds: ids })
  }

  const commitPoll = (): void => {
    const num = Number(pollDraft.trim())
    if (!Number.isSafeInteger(num)) {
      setError('pollIntervalMs must be an integer between 1000 and 60000')
      return
    }
    void applyPatch({ pollIntervalMs: num })
  }

  const daemon = status?.daemon
  const dotState = daemon?.compatibility === 'compatible'
    ? 'done'
    : daemon?.compatibility === 'degraded'
      ? 'warning'
      : daemon?.compatibility === 'incompatible'
        ? 'error'
        : 'idle'

  return (
    <div className="th-settings-root">
      <KnobsPanel scope="th">
        <h3 className="th-settings-head">{t('sectionTitle')}</h3>

        <KnobRow
          title={t('wakeBridgeTitle')}
          description={t('wakeBridgeDesc')}
          control={
            <Switch
              label={t('wakeBridgeTitle')}
              checked={settings.wakeBridgeEnabled}
              disabled={saving}
              onChange={(checked: boolean) => { void applyPatch({ wakeBridgeEnabled: checked }) }}
            />
          }
        />

        <KnobRow
          title={t('commandTitle')}
          description={t('commandDesc')}
          control={
            <div className={KNOBS_INPUT_GROUP_CLASS}>
              <Input
                id={commandInputId}
                value={commandDraft}
                placeholder={t('commandPlaceholder')}
                onChange={(e: { target: { value: string } }) => setCommandDraft(e.target.value)}
                onBlur={() => {
                  if (commandDraft.trim() !== settings.harnessCommand) {
                    void applyPatch({ harnessCommand: commandDraft.trim() || null })
                  }
                }}
              />
              <Button
                className={KNOBS_RESET_BUTTON_CLASS}
                variant="outline"
                size="sm"
                aria-label={t('resetButton')}
                onClick={() => { void applyPatch({ harnessCommand: null }) }}
              >
                <IconRefreshOutlineRegular size={14} />
              </Button>
            </div>
          }
        />

        <KnobRow
          title={t('profilesTitle')}
          description={t('profilesDesc')}
          control={
            <div className={KNOBS_INPUT_GROUP_CLASS}>
              <Input
                id={profilesInputId}
                value={profilesDraft}
                onChange={(e: { target: { value: string } }) => setProfilesDraft(e.target.value)}
                onBlur={commitProfiles}
              />
              <Button
                className={KNOBS_RESET_BUTTON_CLASS}
                variant="outline"
                size="sm"
                aria-label={t('resetButton')}
                onClick={() => { void applyPatch({ profileIds: null }) }}
              >
                <IconRefreshOutlineRegular size={14} />
              </Button>
            </div>
          }
        />

        <KnobRow
          title={t('pollTitle')}
          description={t('pollDesc')}
          control={
            <div className={KNOBS_INPUT_GROUP_CLASS}>
              <Input
                id={pollInputId}
                value={pollDraft}
                onChange={(e: { target: { value: string } }) => setPollDraft(e.target.value)}
                onBlur={commitPoll}
              />
              <Button
                className={KNOBS_RESET_BUTTON_CLASS}
                variant="outline"
                size="sm"
                aria-label={t('resetButton')}
                onClick={() => { void applyPatch({ pollIntervalMs: null }) }}
              >
                <IconRefreshOutlineRegular size={14} />
              </Button>
            </div>
          }
        />

        <KnobRow
          title={t('daemonRowTitle')}
          description={daemon?.online
            ? `${daemon.url ?? '127.0.0.1'} · v${daemon.version ?? '0.87.x'}`
            : (daemon?.error ?? daemon?.startGuidance ?? 'python3 -m harness.host.server')}
          control={<StateDot state={dotState} />}
        />

        {status?.bridge.profileSnippetYaml && (
          <KnobRow
            title={t('bridgeSnippetTitle')}
            description={t('bridgeSnippetDesc')}
            control={
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  void navigator.clipboard?.writeText(status.bridge.profileSnippetYaml).then(() => {
                    setCopied(true)
                    setTimeout(() => setCopied(false), 1800)
                  }).catch(() => {})
                }}
              >
                {copied ? t('copied') : t('copySnippet')}
              </Button>
            }
          />
        )}

        {settings.hasOverrides && (
          <KnobRow
            title={t('resetButton')}
            control={
              <Button variant="outline" size="sm" disabled={saving} onClick={() => { void applyPatch({ reset: true }) }}>
                {t('resetButton')}
              </Button>
            }
          />
        )}

        {error && <div className="th-error">{error}</div>}
      </KnobsPanel>
    </div>
  )
}
