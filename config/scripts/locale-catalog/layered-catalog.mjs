import fs from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { mergeLocaleCatalog } from '../../../src/shared/i18n/merge-locale-catalog.ts'

function overlayPath(file) {
  const normalized = file.replaceAll('\\', '/')
  const marker = '/src/renderer/src/i18n/locales/'
  const index = normalized.lastIndexOf(marker)
  if (index !== -1) {
    return path.join(
      normalized.slice(0, index),
      'src',
      'shared',
      'i18n',
      'nipcat-overlays',
      path.basename(file)
    )
  }
  const dir = path.dirname(file)
  const root = path.basename(dir) === 'locales' ? path.dirname(dir) : dir
  return path.join(root, 'nipcat-overlays', path.basename(file))
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'))
}

async function optionalJson(file, read = readJson) {
  try {
    return await read(file)
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error
    }
    return {}
  }
}

export async function readCatalog(file, read = readJson) {
  const base = await read(file)
  const overlay = await optionalJson(overlayPath(file), read)
  return base === undefined || overlay === undefined ? undefined : mergeLocaleCatalog(base, overlay)
}

export async function checkOverlayNames(dir, names) {
  const overlayDir = path.dirname(overlayPath(path.join(dir, 'en.json')))
  const files = await fs.readdir(overlayDir).catch((error) => {
    if (error.code !== 'ENOENT') {
      throw error
    }
    return []
  })
  for (const file of files) {
    if (file.endsWith('.json') && file !== 'en-runtime-required.json' && !names.includes(file)) {
      throw new Error(`No upstream catalog for ${path.join(overlayDir, file)}`)
    }
  }
}

function partition(catalog, english, isEnglishSource) {
  const base = {}
  const overlay = {}
  for (const [name, value] of Object.entries(catalog)) {
    if (typeof value === 'string') {
      const other = name.replace(/_(zero|one|two|few|many)$/, '_other')
      const belongsToOverlay = isEnglishSource
        ? !Object.hasOwn(english, name)
        : Object.hasOwn(english, name) || Object.hasOwn(english, other)
      const target = belongsToOverlay ? overlay : base
      target[name] = value
    } else {
      const child = partition(value, english[name] ?? {}, isEnglishSource)
      if (Object.keys(child.base).length || Object.keys(value).length === 0) {
        base[name] = child.base
      }
      if (Object.keys(child.overlay).length) {
        overlay[name] = child.overlay
      }
    }
  }
  return { base, overlay }
}

async function writeChanged(file, catalog, rebuild = false) {
  if (!rebuild && isDeepStrictEqual(await optionalJson(file), catalog)) {
    return
  }
  const temporary = `${file}.${process.pid}.tmp`
  await fs.writeFile(temporary, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8')
  await fs.rename(temporary, file)
}

export async function writeCatalog(file, catalog, { rebuild = false } = {}) {
  const overlayFile = overlayPath(file)
  const dir = path.dirname(overlayFile)
  const isEnglishSource = path.basename(file) === 'en.json'
  const englishFile = isEnglishSource ? file : path.join(dir, 'en.json')
  const english = await optionalJson(englishFile)
  const { base, overlay } = partition(catalog, english, isEnglishSource)
  await fs.mkdir(dir, { recursive: true })
  await writeChanged(overlayFile, overlay)
  await writeChanged(file, base, rebuild)
}
