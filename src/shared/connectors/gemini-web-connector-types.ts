export type GeminiWebMachineInfo = {
  id: string
  name: string
  hostname: string
  platform: string
}

export type GeminiWebConnectorStatus = {
  running: boolean
  disabled: boolean
  machine: GeminiWebMachineInfo | null
  host: '127.0.0.1'
  port: number | null
  mcpPath: string | null
  localMcpUrl: string | null
  healthUrl: string | null
  ngrokCommand: string | null
  cloudflaredCommand: string | null
  toolsCount: number
  botsEnabled: boolean
  botCount: number
  updatedAt: string | null
}
