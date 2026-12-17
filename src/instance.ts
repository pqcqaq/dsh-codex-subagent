// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti).
import { mkdir, mkdtemp, readdir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { BridgeSettings } from './types.js'

/** Release function returned by {@link claimFiles}. */
export type ReleaseClaims = () => Promise<void>

/** Read the POSIX errno code Node attaches to filesystem errors. */
function errnoCode(error: Error): string | undefined {
  return 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

// Rename a nonempty directory into place: competing instances cannot replace
// it. Unique owner names keep stale cleanup from deleting a successor's claim.
async function lock(path: string): Promise<ReleaseClaims> {
  const target = path + '.bridge-lock'
  const staging = await mkdtemp(target + '-')
  const owner = process.pid + '-' + randomUUID()
  const release = async (dir: string, key: string): Promise<void> => {
    await unlink(join(dir, key)).catch((error: Error) => {
      if (errnoCode(error) !== 'ENOENT') throw error
    })
    await rmdir(dir).catch((error: Error) => {
      const code = errnoCode(error)
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error
    })
  }
  try {
    await writeFile(join(staging, owner), '', { mode: 0o600 })
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await rename(staging, target)
        return () => release(target, owner)
      } catch (error) {
        const code = error instanceof Error ? errnoCode(error) : undefined
        if (code !== 'EEXIST' && code !== 'ENOTEMPTY' && code !== 'EPERM') throw error
      }
      const files: string[] = await readdir(target).catch((error: Error): string[] => {
        if (errnoCode(error) !== 'ENOENT') throw error
        return []
      })
      if (files.length === 0) continue
      if (files.length !== 1) break
      const first = files[0]
      if (first === undefined) break
      const match = /^([1-9]\d*)-[0-9a-f-]{36}$/.exec(first)
      const ownerPid = match?.[1]
      if (ownerPid === undefined) break
      try {
        process.kill(Number(ownerPid), 0)
      } catch (error) {
        if (!(error instanceof Error) || errnoCode(error) !== 'ESRCH') throw error
        await release(target, first)
        continue
      }
      if (Number(ownerPid) !== process.pid) break
      await delay(40) // let an unloading plugin in this host finish its last save
    }
    throw new Error('Bridge file in use: ' + path)
  } catch (error) {
    await release(staging, owner)
    throw error
  }
}

export async function claimFiles(settings: BridgeSettings): Promise<ReleaseClaims> {
  const held: ReleaseClaims[] = []
  const release: ReleaseClaims = async () => { await Promise.all(held.splice(0).map((off) => off())) }
  try {
    for (const key of ['endpointFile', 'workersFile'] as const) {
      const file = settings[key]
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      settings[key] = await realpath(file).catch(async (error: Error) => {
        if (errnoCode(error) !== 'ENOENT') throw error
        return join(await realpath(dirname(file)), basename(file))
      })
      held.push(await lock(settings[key]))
    }
    return release
  } catch (error) {
    await release()
    throw error
  }
}
