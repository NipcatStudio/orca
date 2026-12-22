import React, { useEffect, useState } from 'react'
import { Check, Copy, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { useTranslate } from '@/i18n/use-translate'
import { botHostTarget } from '@/lib/bot-hosts'
import { onBotsChanged } from '@/lib/bots-changed-window-event'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import type { GeminiWebConnectorStatus } from '../../../../../shared/connectors/gemini-web-connector-types'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import { SettingsBadge, SettingsSubsectionHeader } from '../form-controls/SettingsFormControls'

type CopyField = 'machine' | 'mcpPath' | 'cloudflared' | 'ngrok'

async function writeClipboard(text: string): Promise<void> {
  if (typeof window !== 'undefined' && window.api?.ui?.writeClipboardText) {
    await window.api.ui.writeClipboardText(text)
    return
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  throw new Error('clipboard_unavailable')
}

async function rotateGeminiWebKey(
  hostId: ExecutionHostId,
  onStatus: (status: GeminiWebConnectorStatus) => void,
  onSuccess: () => void,
  onError: () => void,
  onFinally: () => void
): Promise<void> {
  try {
    const next = await callRuntimeRpc<GeminiWebConnectorStatus>(
      botHostTarget(hostId),
      'bots.geminiWeb.rotateKey',
      null
    )
    onStatus(next)
    onSuccess()
  } catch {
    onError()
  } finally {
    onFinally()
  }
}

function CopyableRow({
  label,
  value,
  copied,
  copyLabel,
  onCopy
}: {
  label: string
  value: string
  copied: boolean
  copyLabel: string
  onCopy: () => void
}): React.JSX.Element {
  return (
    <div className="flex items-center gap-3 px-3 py-2 text-xs">
      <span className="w-28 shrink-0 text-muted-foreground">{label}</span>
      <code className="min-w-0 flex-1 truncate font-mono text-foreground select-all">{value}</code>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        aria-label={copyLabel}
        onClick={onCopy}
        className="shrink-0 gap-1"
      >
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        <span>{copyLabel}</span>
      </Button>
    </div>
  )
}

export function GeminiWebConnectorCard({
  hostId
}: {
  hostId: ExecutionHostId
}): React.JSX.Element | null {
  const t = useTranslate()
  const [status, setStatus] = useState<GeminiWebConnectorStatus | null>(null)
  const [rotating, setRotating] = useState(false)
  const [copiedField, setCopiedField] = useState<CopyField | null>(null)

  useEffect(() => {
    let live = true
    const read = (): void => {
      void callRuntimeRpc<GeminiWebConnectorStatus>(
        botHostTarget(hostId),
        'bots.geminiWeb.status',
        null
      ).then(
        (next) => {
          if (live) {
            setStatus(next)
          }
        },
        () => {
          if (live) {
            setStatus(null)
          }
        }
      )
    }
    read()
    const stop = onBotsChanged(read, hostId, { kinds: ['settings'] })
    return () => {
      live = false
      stop()
    }
  }, [hostId])

  if (!status) {
    return null
  }

  const copyValue = async (
    field: CopyField,
    value: string,
    successMessage: string
  ): Promise<void> => {
    try {
      await writeClipboard(value)
      setCopiedField(field)
      toast.success(successMessage)
      window.setTimeout(() => {
        setCopiedField((current) => (current === field ? null : current))
      }, 1500)
    } catch {
      toast.error(t('settings.bots.geminiWeb.copyFailed', 'Failed to copy to clipboard'))
    }
  }

  const handleRotateKey = (): Promise<void> => {
    setRotating(true)
    return rotateGeminiWebKey(
      hostId,
      setStatus,
      () =>
        toast.success(
          t(
            'settings.bots.geminiWeb.rotated',
            'Secret key rotated. Update the MCP path in Gemini Web.'
          )
        ),
      () => toast.error(t('settings.bots.geminiWeb.rotateFailed', 'Failed to rotate secret key')),
      () => setRotating(false)
    )
  }

  const badgeText = status.running
    ? t('settings.bots.geminiWeb.running', 'Running · {{host}}:{{port}}', {
        host: status.host,
        port: status.port
      })
    : status.disabled
      ? t('settings.bots.geminiWeb.disabled', 'Disabled')
      : t('settings.bots.geminiWeb.stopped', 'Stopped')

  return (
    <section className="space-y-3" data-testid="gemini-web-connector-card">
      <SettingsSubsectionHeader
        title={
          <span className="inline-flex items-center gap-2">
            <span>{t('settings.bots.geminiWeb.title', 'Gemini Web Connector')}</span>
            <SettingsBadge tone={status.running ? 'accent' : 'muted'}>{badgeText}</SettingsBadge>
          </span>
        }
        description={t(
          'settings.bots.geminiWeb.description',
          'Local Streamable HTTP MCP endpoint for Gemini Web Developer Mode. Expose the local port with a tunnel and paste the MCP path.'
        )}
        action={
          status.running ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={rotating}
              onClick={() => void handleRotateKey()}
              className="gap-1.5"
            >
              <RefreshCw className={rotating ? 'size-3.5 animate-spin' : 'size-3.5'} />
              <span>
                {rotating
                  ? t('settings.bots.geminiWeb.rotating', 'Rotating…')
                  : t('settings.bots.geminiWeb.rotateKey', 'Rotate key')}
              </span>
            </Button>
          ) : null
        }
      />

      {status.running && status.mcpPath && status.machine ? (
        <div className="divide-y divide-border rounded-md border border-border bg-muted/20">
          <CopyableRow
            label={t('settings.bots.geminiWeb.machine', 'Machine')}
            value={status.machine.name}
            copied={copiedField === 'machine'}
            copyLabel={t('settings.bots.geminiWeb.copyMachine', 'Copy machine')}
            onCopy={() =>
              void copyValue(
                'machine',
                status.machine!.name,
                t('settings.bots.geminiWeb.copiedMachine', 'Machine name copied')
              )
            }
          />
          <CopyableRow
            label={t('settings.bots.geminiWeb.mcpPath', 'MCP path')}
            value={status.mcpPath}
            copied={copiedField === 'mcpPath'}
            copyLabel={t('settings.bots.geminiWeb.copyMcpPath', 'Copy path')}
            onCopy={() =>
              void copyValue(
                'mcpPath',
                status.mcpPath!,
                t('settings.bots.geminiWeb.copiedMcpPath', 'MCP path copied')
              )
            }
          />
          {status.cloudflaredCommand ? (
            <CopyableRow
              label={t('settings.bots.geminiWeb.cloudflared', 'Cloudflare tunnel')}
              value={status.cloudflaredCommand}
              copied={copiedField === 'cloudflared'}
              copyLabel={t('settings.bots.geminiWeb.copyTunnel', 'Copy command')}
              onCopy={() =>
                void copyValue(
                  'cloudflared',
                  status.cloudflaredCommand!,
                  t('settings.bots.geminiWeb.copiedTunnel', 'Tunnel command copied')
                )
              }
            />
          ) : null}
          {status.ngrokCommand ? (
            <CopyableRow
              label={t('settings.bots.geminiWeb.ngrok', 'ngrok tunnel')}
              value={status.ngrokCommand}
              copied={copiedField === 'ngrok'}
              copyLabel={t('settings.bots.geminiWeb.copyNgrok', 'Copy ngrok')}
              onCopy={() =>
                void copyValue(
                  'ngrok',
                  status.ngrokCommand!,
                  t('settings.bots.geminiWeb.copiedTunnel', 'Tunnel command copied')
                )
              }
            />
          ) : null}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          {status.disabled
            ? t(
                'settings.bots.geminiWeb.disabledDetail',
                'Disabled via ORCA_GEMINI_WEB_DISABLED=1.'
              )
            : t(
                'settings.bots.geminiWeb.stoppedDetail',
                'Gemini Web Connector is not running on this computer.'
              )}
        </p>
      )}
    </section>
  )
}
