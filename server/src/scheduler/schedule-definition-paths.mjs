const ignoredDirectories = new Set(['node_modules', 'vendor', 'build', 'dist', 'target', 'coverage'])

export function isIgnoredDefinitionEntry(name) {
  return name.startsWith('.') || ignoredDirectories.has(name)
}
