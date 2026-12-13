import { createLocalAskerImageReader, type LocalChannelRegistry } from './local-channel-registry'
// A request's images for its turn, each connector's own way, all into the attachment store.
import type { ConnectorCloudFeature } from '../../shared/connector-cloud-features'
import { cloudConversation } from '../../shared/connectors/connector-cloud-contract'
import { postConnectorAction } from '../connector-cloud/connector-actions'
import type { ConnectorTransport } from '../connector-cloud/connector-machine'
import { getAgentSessionAttachmentStore } from '../native-chat/agent-session-attachments/agent-session-attachment-store-registry'
import { connectorAskerImages, type AskerImages } from './connector-asker-images'

async function storeAskerImage(name: string, bytes: Buffer): Promise<string> {
  const attachments = getAgentSessionAttachmentStore()
  if (!attachments) {
    throw new Error('no attachment store')
  }
  return await attachments.storeFile(name, bytes)
}

/** Cloud connectors fetch turn images through Orca Cloud's `read --download`; local connectors pass
 *  their already-saved `images` directly on `ConnectorMessage`. */
export function connectorTurnImages(sources: {
  localChannels?: LocalChannelRegistry
  cloud: () => (ConnectorTransport & { cloudFeatures(): ReadonlySet<string> | null }) | null
}): AskerImages {
  return connectorAskerImages({
      read: async ({ botId, ref, fileId, conversation }, imageSignal) => {
        if (sources.localChannels?.capabilities(conversation.source)?.askerImages) {
          const image = await createLocalAskerImageReader(sources.localChannels)(
            { botId, ref, fileId, conversation },
            imageSignal
          )
          return image ? { bytes: image.bytes, name: image.name ?? fileId } : null
        }
        const cloud = sources.cloud()
        const about = cloudConversation(conversation)
        // A cloud that can't stream a file leaves it to the agent's own download.
        if (
          !about ||
          !cloud?.cloudFeatures()?.has('files.direct' satisfies ConnectorCloudFeature)
        ) {
          return null
        }
        return await postConnectorAction(
          cloud,
          {
            botId,
            verb: 'read',
            ref,
            args: { download: fileId, stream: true },
            ...(about ? { conversation: about } : {})
          },
          imageSignal
        )
      },
      store: storeAskerImage
  })
}
