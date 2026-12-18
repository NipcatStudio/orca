import type { OrcaSignInServer } from '../../../../shared/bots/host-orca-sign-in'
import { ConnectorActError, signedOutError } from './connector-act-error'

/** A cloud failure in words; only an answer that never came is "didn't answer". */
export function actFailure(
  verb: string,
  ref: string | undefined,
  failure: { status: number | null; error: string | null; sessionRefused?: true },
  host: { server: OrcaSignInServer; botName: string }
): ConnectorActError {
  // Signed out, or a sign-in the connector-token route still refused after the session refresh.
  if (failure.sessionRefused || (failure.status === 401 && failure.error === 'signed_out')) {
    return signedOutError(host)
  }
  if (failure.status === null || failure.status >= 500 || failure.status === 429) {
    if (verb === 'set') {
      return new ConnectorActError(
        'connector_set_unknown',
        `Orca Cloud didn't answer, so the change may have been made. Read ${ref ?? 'the issue'} before trying again.`
      )
    }
    // A reply's files may have been queued too: a retry under new ids would post them twice.
    if (verb === 'post' || verb === 'attach' || verb === 'reply') {
      return new ConnectorActError(
        'connector_post_unknown',
        `Orca Cloud didn't answer, so the ${verb === 'post' ? 'post' : 'file'} may have gone. Read ${ref ?? (verb === 'reply' ? 'the thread that woke you' : 'the place')} before trying again.`
      )
    }
    if (verb === 'canvas' || verb === 'list') {
      return new ConnectorActError(
        'connector_post_unknown',
        `Orca Cloud didn't answer, so the ${verb} may have been created. Check ${ref ?? 'the channel'} before trying again.`
      )
    }
    return new ConnectorActError(
      'connector_unavailable',
      verb === 'edit' || verb === 'delete'
        ? `Orca Cloud didn't answer, so the ${verb} may have gone through. Read ${ref ?? 'the message'} before trying again.`
        : "Orca Cloud didn't answer; nothing was done. Try again in a moment."
    )
  }
  if (failure.status === 404 && failure.error === 'unknown_bot') {
    return new ConnectorActError(
      'bot_not_in_cloud',
      "This bot isn't on Orca Cloud from this machine yet: connect it to Slack, Linear or GitHub, or wait a moment after connecting it."
    )
  }
  const reason = failure.error ?? `HTTP ${failure.status}`
  return failure.status === 400
    ? new ConnectorActError(
        'connector_invalid_request',
        `Orca Cloud refused the request (${reason}).`
      )
    : new ConnectorActError('connector_refused', `Orca Cloud refused it (${reason}).`)
}
