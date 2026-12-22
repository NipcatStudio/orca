type Catalog = { [name: string]: string | Catalog }

function isGroup(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype
  )
}

export function mergeLocaleCatalog(base: unknown, additions: unknown, prefix = ''): Catalog {
  if (!isGroup(base) || !isGroup(additions)) {
    throw new Error(`Expected locale objects at ${prefix || '<root>'}`)
  }
  const result: Catalog = {}
  const baseKeys = new Set(Object.keys(base))
  const extraKeys = new Set(Object.keys(additions))
  for (const name of [...baseKeys, ...[...extraKeys].filter((key) => !baseKeys.has(key))]) {
    const path = prefix ? `${prefix}.${name}` : name
    if (name === '__proto__' || name.includes('.')) {
      throw new Error(`Invalid locale key: ${path}`)
    }
    const existing = baseKeys.has(name)
    const added = extraKeys.has(name)
    const value = existing ? base[name] : additions[name]
    if (existing && added && (!isGroup(value) || !isGroup(additions[name]))) {
      throw new Error(`Locale overlay conflict: ${path}`)
    }
    result[name] =
      typeof value === 'string'
        ? value
        : mergeLocaleCatalog(existing ? value : {}, added ? additions[name] : {}, path)
  }
  return result
}
