import ts from 'typescript'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('..', import.meta.url))
const config = ts.parseJsonConfigFileContent(
  {
    compilerOptions: {
      target: 'ES2023',
      module: 'NodeNext',
      strict: true,
      allowImportingTsExtensions: true,
      noEmit: true,
      skipLibCheck: true,
      types: ['node']
    },
    include: ['src/**/*.ts', 'test/**/*.ts', '../../resources/plugins/types/orca-*.d.ts']
  },
  ts.sys,
  root
)
const program = ts.createProgram(config.fileNames, config.options)
const problems = [...config.errors, ...ts.getPreEmitDiagnostics(program)]
if (problems.length) {
  console.error(
    ts.formatDiagnostics(problems, {
      getCanonicalFileName: (n) => n,
      getCurrentDirectory: () => root,
      getNewLine: () => '\n'
    })
  )
  process.exitCode = 1
} else {
  console.log(`Typechecked ${config.fileNames.length} inputs against Orca worker declarations`)
}
