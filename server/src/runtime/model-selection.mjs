// A local model is a complete choice. Never attach another model's effort.
export function selectModel({ model, effort }, defaults) {
  const selected = model && model !== 'default' ? model : null
  const inherited = defaults?.model === 'default' ? null : defaults
  return {
    model: selected ?? inherited?.model ?? null,
    effort: effort && effort !== 'default' ? effort : selected ? null : inherited?.effort ?? null,
  }
}

export function verifiedSelection(catalog, model, effort) {
  const selected = catalog.source === 'live' && catalog.models.find(item => item.id === model)
  return Boolean(selected && model !== 'default' && (effort === null || selected.reasoningLevels.includes(effort)))
}
