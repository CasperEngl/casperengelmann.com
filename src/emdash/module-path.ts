import { fileURLToPath } from 'node:url'

/**
 * A plugin file's absolute path, for EmDash's build-time plugin descriptors.
 * On Workers `import.meta.url` is undefined and the path is never read, so
 * the module must still load: it returns the relative specifier instead.
 */
export function modulePath(moduleUrl: string | undefined, relative?: string) {
  if (!moduleUrl) return relative ?? '.'
  return fileURLToPath(relative ? new URL(relative, moduleUrl) : moduleUrl)
}
