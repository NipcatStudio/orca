import { buildSwiftCliHelper } from './swift-cli-helper-macos.mjs'

buildSwiftCliHelper({
  nativeDir: 'orca-mac-update',
  executable: 'orca-mac-update',
  argv: process.argv.slice(2),
  minimumMacOSVersion: '13.4'
})
