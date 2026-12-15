type Translate = (key: string, fallback: string) => string

export function fieldName(field: string, t: Translate): string {
  if (field === 'externalSync') {
    return t('bots.items.sync.title', 'External sync')
  }
  return field === 'doneMeans'
    ? t('bots.items.field.doneMeansLower', 'done means')
    : field === 'description'
      ? t('bots.items.field.description', 'description')
      : t('bots.items.field.title', 'title')
}
