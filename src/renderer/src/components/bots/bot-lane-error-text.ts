import { translate } from '@/i18n/i18n'
import { RuntimeRpcCallError } from '@/runtime/rpc/calls/runtime-rpc-result'

const LANE_ERROR_TEXT: Readonly<Record<string, () => string>> = {
  lane_slug_in_use: () =>
    translate('bots.lanes.errors.slugInUse', 'Another active lane already uses that slug.'),
  lane_invalid_slug: () =>
    translate(
      'bots.lanes.errors.invalidSlug',
      'Slug must use lowercase letters, numbers, and hyphens.'
    ),
  lane_home_reserved: () =>
    translate('bots.lanes.errors.homeReserved', 'The Home lane cannot be archived or replaced.'),
  lane_chat_already_assigned: () =>
    translate('bots.lanes.errors.chatAssigned', 'This chat already belongs to another lane.'),
  lane_chat_not_found: () =>
    translate('bots.lanes.errors.chatNotFound', 'The selected chat could not be found.'),
  lane_archived: () => translate('bots.lanes.errors.archived', 'This lane has been archived.'),
  lane_not_found: () => translate('bots.lanes.errors.notFound', 'This lane no longer exists.'),
  lane_version_conflict: () =>
    translate('bots.lanes.errors.conflict', 'This lane changed elsewhere. Refresh and try again.'),
  lane_access_denied: () =>
    translate('bots.lanes.errors.accessDenied', 'You do not have access to this lane.'),
  lane_invalid_agent: () =>
    translate('bots.lanes.errors.invalidAgent', 'The selected agent is not valid for this lane.'),
  lane_chat_required: () =>
    translate('bots.lanes.errors.chatRequired', 'Migrating open items requires a source chat.')
}

/** Human-readable copy for a lane RPC or controller error code; null for unrelated errors. */
export function botLaneErrorText(error: unknown): string | null {
  const code =
    (error instanceof RuntimeRpcCallError ? error.code : undefined) ??
    (error instanceof Error ? error.message : undefined)
  return code ? (LANE_ERROR_TEXT[code]?.() ?? null) : null
}
