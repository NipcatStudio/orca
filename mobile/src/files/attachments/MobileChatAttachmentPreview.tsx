import { useMobileTranslation, useMobileUiLocale } from '../../i18n/use-mobile-translation'
import { HostUpdateNotice } from '../../host-update-notice/HostUpdateNotice'
import type { Translate } from '../../i18n/mobile-i18n'
import {
  TEXT_ATTACHMENT_HOST_UPDATE_ERROR,
  useMobileChatAttachmentReader,
  useStableMobileChatAttachmentReader
} from './mobile-chat-attachment-read'
import { useState, useEffect, useCallback } from 'react'
import { Pressable, Text, View } from 'react-native'
import { ChevronLeft } from 'lucide-react-native'
import { NavBar } from '../../components/nav-bar/NavBar'
import { NavBarButton } from '../../components/nav-bar/NavBarButton'
import { MobileStateView } from '../../components/feedback/MobileStateView'
import { AttachmentTextScrollView } from './AttachmentTextScrollView'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useWorkspaceRouteHandoff } from '../../navigation/workspace-route-handoff'
import { useWorkspaceClient } from '../../worktree/execution-hosts/use-workspace-client'
import type { AttachmentTextSource } from '../../../../src/shared/attachment-text/attachment-text-source'
import { createAttachmentTextPreviewHook } from '../../../../src/shared/attachment-text/use-attachment-text-preview'
import { chatTextAttachmentName } from '../../../../src/shared/native-chat/attachments/native-chat-text-attachment-references'
import { MOBILE_BRIDGE_MAX_FRAME_BYTES } from '../../../../src/shared/mobile-bridge/mobile-bridge-frame-bytes'
import { useClipboardWriter } from '../../platform/clipboard/clipboard'
import { intlLocaleFor } from '../../i18n/ui-intl-locale'
import { classifyMobileArtifact } from '../preview/mobile-artifact-kind'
import { MobileHtmlPreview } from '../preview/documents/MobileHtmlPreview'
import {
  MobilePreviewSourceTabs,
  usePreviewSourceMode
} from '../preview/documents/MobilePreviewSourceTabs'
import { chatAttachmentPreviewStylesSheet } from '../preview/mobile-file-preview-styles'
import type { MobileFilePreviewRouteParams } from '../preview/mobile-file-preview-route'
import { useThemedStyles } from '../../theme/themed-styles'
import { useRetryOnReadyResource } from '../preview/use-mobile-file-preview-load'
import { recomputeOn } from '../../hooks/recompute-on'
import {
  loadMobileChatAttachmentHtml,
  type MobileChatAttachmentHtmlResult
} from './mobile-chat-attachment-html'

const useAttachmentTextPreview = createAttachmentTextPreviewHook({
  useState,
  useEffect,
  useCallback
})

export function MobileChatAttachmentPreview({ params }: { params: MobileFilePreviewRouteParams }) {
  const styles = useThemedStyles(chatAttachmentPreviewStylesSheet)
  const t = useMobileTranslation()
  const locale = intlLocaleFor(useMobileUiLocale())
  const { client, state } = useWorkspaceClient(params.hostId)
  const router = useWorkspaceRouteHandoff()
  const clipboard = useClipboardWriter()
  const path = params.absolutePath ?? ''
  const connectedAt = client?.getLastConnectedAt()
  const generation = client?.getGeneration?.()
  const read = useMemo(
    () =>
      recomputeOn([connectedAt, generation, state], () => createMobileChatAttachmentReader(client)),
    [client, connectedAt, generation, state]
  )
  const { source, revision, busy, error, readError, setError, setBusy, demand, retry } =
    useAttachmentTextPreview(path, read)
  const isHtmlAttachment = classifyMobileArtifact(path) === 'html'
  const [previewMode, setPreviewMode] = usePreviewSourceMode(path, undefined)
  const attachmentSize = recomputeOn([revision], () => source.size)
  const [htmlLoad, setHtmlLoad] = useState<{
    source: AttachmentTextSource
    result: MobileChatAttachmentHtmlResult
  } | null>(null)
  const htmlResult = htmlLoad?.source === source ? htmlLoad.result : null

  useEffect(() => {
    if (!isHtmlAttachment || attachmentSize === null || readError) {
      return
    }
    let cancelled = false
    void loadMobileChatAttachmentHtml(source).then((result) => {
      if (!cancelled && !source.disposed) {
        setHtmlLoad({ source, result })
      }
    })
    return () => {
      cancelled = true
    }
  }, [isHtmlAttachment, source, attachmentSize, readError])

  const readyHtml = isHtmlAttachment && htmlResult?.kind === 'ready' ? htmlResult.html : null
  const htmlLoading = isHtmlAttachment && !readError && htmlResult === null
  const displayError = error || (htmlResult?.kind === 'error' ? htmlResult.message : '')
  const htmlFallbackNotice =
    htmlResult?.kind === 'too-large'
      ? t('files.filePreviewResponse.fileTooLarge', 'File too large for mobile preview')
      : htmlResult?.kind === 'invalid'
        ? t('files.filePreviewResponse.binaryUnavailable', 'Binary preview unavailable')
        : null

  // Reserve envelope space, then validate actual JSON escaping before publishing to the phone clipboard.
  const smallCopy =
    attachmentSize !== null && attachmentSize + 4096 <= MOBILE_BRIDGE_MAX_FRAME_BYTES
  const copy = async () => {
    setError('')
    if (source.disposed) {
      return
    }
    setBusy(true)
    try {
      const text = await source.copyText()
      if (exceedsAttachmentClipboardFrame(text)) {
        throw new Error('Full Copy for this attachment needs the upcoming phone update.')
      }
      source.assertCurrent()
      await clipboard.writeText(text)
    } catch (cause) {
      if (!source.disposed) {
        setError(cause instanceof Error ? cause.message : 'Unable to copy attachment. Try again.')
      }
    } finally {
      if (!source.disposed) {
        setBusy(false)
      }
    }
  }

  const action = (label: string, disabled: boolean, onActivate: () => void) => (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onActivate}
      style={[styles.backButton, disabled && styles.saveButtonDisabled]}
    >
      <Text style={styles.meta}>{label}</Text>
    </Pressable>
  )
  return (
    <SafeAreaView edges={['bottom']} style={styles.container}>
      {/* The file preview's bar: back, then the attachment's name with its size under it. */}
      <SafeAreaView edges={['top']} style={styles.header}>
        <NavBar
          leading={
            <NavBarButton
              icon={ChevronLeft}
              accessibilityLabel={t('common.back', 'Back')}
              onPress={() => {
                source.dispose()
                router.back()
              }}
            />
          }
          title={chatTextAttachmentName(
            path,
            t('chat.textAttachmentPreview.pastedText', 'Pasted text')
          )}
          subtitle={
            attachmentSize === null
              ? t('chat.textAttachmentPreview.textAttachment', 'Text attachment')
              : t('chat.textAttachmentPreview.byteSize', '{{size}} bytes', {
                  size: attachmentSize.toLocaleString(locale)
                })
          }
          accessory={
            readyHtml !== null ? (
              <MobilePreviewSourceTabs
                mode={previewMode}
                onModeChange={setPreviewMode}
                previewLabel={t(
                  'components.htmlPreview.previewRenderedHtml',
                  'Preview rendered HTML'
                )}
                sourceLabel={t('components.htmlPreview.viewHtmlSource', 'View HTML source')}
              />
            ) : null
          }
        />
      </SafeAreaView>
      <View style={styles.topBar}>
        {action(t('common.copy', 'Copy'), busy || !smallCopy, () => void copy())}
        {action(t('common.save', 'Save'), true, () => {})}
        {action(t('common.retry', 'Retry'), busy, retry)}
      </View>
      <Text style={styles.meta}>
        {smallCopy
          ? t('chat.textAttachmentPreview.saveUpdate', 'Save will be available in a phone update.')
          : t(
              'chat.textAttachmentPreview.fullCopySaveUpdate',
              'Full Copy and Save for this attachment will be available in a phone update.'
            )}
      </Text>
      {displayError === TEXT_ATTACHMENT_HOST_UPDATE_ERROR ? (
        // Announced as the error line was, so a screen reader hears why the attachment stayed empty.
        <View accessibilityRole="alert">
          <HostUpdateNotice
            variant="row"
            hostId={params.hostId}
            feature={t(
              'chat.textAttachmentPreview.hostUpdateFeature',
              'Text attachments need a newer version.'
            )}
          />
        </View>
      ) : displayError ? (
        <Text accessibilityRole="alert" style={styles.errorText}>
          {formatAttachmentPreviewError(displayError, t)}
        </Text>
      ) : null}
      {htmlFallbackNotice ? <Text style={styles.truncatedBar}>{htmlFallbackNotice}</Text> : null}
      {readyHtml !== null ? (
        <MobileHtmlPreview
          html={readyHtml}
          mode={previewMode}
          renderSource={() => (
            <AttachmentTextScrollView source={source} revision={revision} demand={demand} />
          )}
        />
      ) : htmlLoading ? (
        <MobileStateView
          loading
          title={t('files.filePreviewScreen.loading', 'Loading preview...')}
        />
      ) : (
        <AttachmentTextScrollView source={source} revision={revision} demand={demand} />
      )}
    </SafeAreaView>
  )
}

export function exceedsAttachmentClipboardFrame(text: string): boolean {
  const budget = MOBILE_BRIDGE_MAX_FRAME_BYTES - 4096
  // JSON escapes a UTF-16 unit to at most six bytes.
  if (text.length * 6 + '{"value":""}'.length <= budget) {
    return false
  }
  return new TextEncoder().encode(JSON.stringify({ value: text })).length > budget
}

export function formatAttachmentPreviewError(message: string, t: Translate): string {
  switch (message) {
    case 'Attachment changed while it was loading.':
      return t('chat.attachmentPreview.changed', 'Attachment changed while it was loading.')
    case 'Unreadable attachment reply. Try again.':
      return t(
        'chat.textAttachmentPreview.unreadableReply',
        'Unreadable attachment reply. Try again.'
      )
    case 'Attachment changed or its reply was incomplete. Close it and try again.':
      return t(
        'chat.textAttachmentPreview.incompleteReply',
        'Attachment changed or its reply was incomplete. Close it and try again.'
      )
    case 'This file cannot be previewed as text. Save it to open it in another app.':
      return t(
        'chat.textAttachmentPreview.notText',
        'This file cannot be previewed as text. Save it to open it in another app.'
      )
    case 'Unable to open attachment. Try again.':
      return t('chat.textAttachmentPreview.openFailed', 'Unable to open attachment. Try again.')
    case 'This file is too large to copy. Save it instead.':
      return t(
        'chat.textAttachmentPreview.copyTooLarge',
        'This file is too large to copy. Save it instead.'
      )
    case 'Connection changed. Retry to reopen the attachment.':
      return t(
        'chat.textAttachmentPreview.connectionChanged',
        'Connection changed. Retry to reopen the attachment.'
      )
    case 'The attachment host changed. Close it and reopen it.':
      return t(
        'chat.textAttachmentPreview.hostChanged',
        'The attachment host changed. Close it and reopen it.'
      )
    case 'Unable to read this attachment. Reconnect and try again. The file may have been removed or changed.':
      return t(
        'chat.textAttachmentPreview.readFailed',
        'Unable to read this attachment. Reconnect and try again. The file may have been removed or changed.'
      )
    case 'Full Copy for this attachment needs the upcoming phone update.':
      return t(
        'chat.textAttachmentPreview.copyFrame',
        'Full Copy for this attachment needs the upcoming phone update.'
      )
    case 'Unable to copy attachment. Try again.':
      return t('chat.textAttachmentPreview.copyFailed', 'Unable to copy attachment. Try again.')
    default:
      return message
  }
}
