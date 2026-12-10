// The gateway key never leaves this module: no tool result, log line or child argv carries it. A
// caller may ask for the endpoint, and gets the address with the key masked.
import { readFileSync, statSync } from 'node:fs'

const MCP_ENDPOINT_PATTERN = /\/mcp\/[A-Za-z0-9_-]{16,}/g
export const MASK = '***'

/** The key file's contents, or why it could not be used; never the key itself in an error. */
export function readGatewayKey(keyFile) {
  if (!keyFile) {
    return { key: null, path: keyFile ?? null, mode: null, problem: 'No key file configured.' }
  }
  try {
    const mode = statSync(keyFile).mode & 0o777
    const key = readFileSync(keyFile, 'utf8').trim()
    if (key === '') {
      return { key: null, path: keyFile, mode, problem: 'The key file is empty.' }
    }
    const problem =
      mode & 0o077
        ? `The key file is readable by other users (mode 0${mode.toString(8)}); run chmod 600 on it.`
        : null
    return { key, path: keyFile, mode, problem }
  } catch (error) {
    return {
      key: null,
      path: keyFile,
      mode: null,
      problem: error instanceof Error ? error.message : String(error)
    }
  }
}

/** The gateway's MCP endpoint for a human to paste into Gemini Web; the key is included. */
export function gatewayMcpEndpoint(gatewayUrl, key) {
  return `${gatewayUrl.replace(/\/+$/, '')}/mcp/${key}`
}

/** The same endpoint with the key masked, for anything an agent, a log or a transcript can reach. */
export function maskEndpoint(endpoint) {
  return String(endpoint).replace(MCP_ENDPOINT_PATTERN, `/mcp/${MASK}`)
}

/** Removes every trace of the key from text a child printed before it reaches a tool result. */
export function redactSecret(text, key) {
  if (typeof text !== 'string' || text === '') {
    return ''
  }
  const masked = maskEndpoint(text)
  return key ? masked.split(key).join(MASK) : masked
}
