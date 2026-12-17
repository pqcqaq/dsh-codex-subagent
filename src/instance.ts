// @ts-nocheck
// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
import { mkdir, mkdtemp, readdir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

// Rename a nonempty directory into place: competing instances cannot replace
// it. Unique owner names keep stale cleanup from deleting a successor's claim.
async function lock(path) {
  const target = path + '.bridge-lock'
  const staging = await mkdtemp(target + '-')
  const owner = process.pid + '-' + randomUUID()
  const release = async (dir, key) => {
    await unlink(join(dir, key)).catch(e => { if (e.code !== 'ENOENT') throw e })
    await rmdir(dir).catch(e => { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e })
  }
  try {
    await writeFile(join(staging, owner), '', { mode: 0o600 })
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await rename(staging, target)
        return () => release(target, owner)
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error
      }
      const files = await readdir(target).catch(e => { if (e.code !== 'ENOENT') throw e; return [] })
      if (files.length === 0) continue
      const match = files.length === 1 && /^([1-9]\d*)-[0-9a-f-]{36}$/.exec(files[0])
      if (!match) break
      try { process.kill(Number(match[1]), 0) }
      catch (e) {
        if (e.code !== 'ESRCH') throw e
        await release(target, files[0])
        continue
      }
      if (Number(match[1]) !== process.pid) break
      await delay(40) // let an unloading plugin in this host finish its last save
    }
    throw new Error('Bridge file in use: ' + path)
  } catch (error) {
    await release(staging, owner)
    throw error
  }
}

export async function claimFiles(settings) {
  const held = []
  const release = async () => { await Promise.all(held.splice(0).map(off => off())) }
  try {
    for (const key of ['endpointFile', 'workersFile']) {
      const file = settings[key]
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      settings[key] = await realpath(file).catch(async error => {
        if (error.code !== 'ENOENT') throw error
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
