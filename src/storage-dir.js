import os from 'node:os'
import { join, resolve } from 'node:path'

/** Resolve the Slim sidecar directory from config, DSH home, or the OS home. */
export function resolveStorageDir(ctx, config = {}) {
  if (typeof config.storageDir === 'string' && config.storageDir.trim()) return resolve(config.storageDir.trim())
  const homeFn = ctx.get?.('dshHomePath')
  if (typeof homeFn === 'function') {
    try {
      const path = homeFn('storages', 'dsh-slim', 'sessions')
      if (typeof path === 'string' && path.length > 0) return path
    } catch {
      // fall through to environment/default home
    }
  }
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim().length > 0
    ? process.env.DSH_HOME
    : join(os.homedir(), '.dsh')
  return join(home, 'storages', 'dsh-slim', 'sessions')
}

