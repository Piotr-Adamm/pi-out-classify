// Limits how many Docling extractions run at once across all pi processes (sessions, subagents).
// Each extraction loads Docling's models and renders pages, so several at once can exhaust RAM on
// a smaller machine.
//
// A slot is a file slot-<n> in a shared directory, published atomically via hard link and holding
// its holder's PID and token. A slot whose holder process is gone is reclaimed by the next waiter.

import { randomBytes } from 'node:crypto'
import { link, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

// How often a waiting call looks for a free slot.
const POLL_MS = 500
// Guards stale/garbage slot removal so two waiters never delete a newly taken slot.
const RECLAIM_LOCK = '.reclaim.lock'
const RECLAIM_STALE_MS = 5000
// Minimum age before an unreadable slot file is treated as garbage rather than an active write.
const GARBAGE_AGE_MS = 2000
// Age after which orphaned .tmp-* / .stale-* files from a crashed process are swept.
const TEMP_STALE_MS = 60_000
const TEMP_FILE_PATTERN = /\.(tmp|stale)-[0-9a-f]+$/

interface Holder {
  pid: number
  token: string
}

// The slot's holder; undefined if the file is missing, 'unreadable' if it is not a holder (yet).
async function readSlot(path: string): Promise<Holder | 'unreadable' | undefined> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return undefined
  }
  try {
    const holder = JSON.parse(text) as Partial<Holder>
    return typeof holder.pid === 'number' && typeof holder.token === 'string'
      ? { pid: holder.pid, token: holder.token }
      : 'unreadable'
  } catch {
    return 'unreadable'
  }
}

async function readHolder(path: string): Promise<Holder | undefined> {
  const slot = await readSlot(path)
  return slot === 'unreadable' ? undefined : slot
}

// Whether a process with this PID exists. EPERM: it exists but belongs to another user.
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

// Publishes a lock file atomically via temp file + hard link so readers never see a half-written
// file; returns false if the target already exists.
async function tryTake(path: string, holder: Holder): Promise<boolean> {
  const temp = `${path}.tmp-${randomBytes(6).toString('hex')}`
  await writeFile(temp, JSON.stringify(holder), { mode: 0o600 })
  try {
    await link(temp, path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return false
    }
    throw error
  } finally {
    await rm(temp, { force: true })
  }
}

async function fileAgeMs(path: string): Promise<number | undefined> {
  try {
    return Date.now() - (await stat(path)).mtimeMs
  } catch {
    return undefined
  }
}

// Acquires the short-lived reclaim lock, safely reclaiming it if its holder is dead or timed out.
async function tryAcquireReclaimLock(lockPath: string, holder: Holder): Promise<boolean> {
  if (await tryTake(lockPath, holder)) {
    return true
  }
  const existing = await readSlot(lockPath)
  if (existing === undefined) {
    return tryTake(lockPath, holder)
  }
  const age = await fileAgeMs(lockPath)
  if (age === undefined) {
    return tryTake(lockPath, holder)
  }
  const stale =
    existing === 'unreadable'
      ? age > RECLAIM_STALE_MS
      : !processAlive(existing.pid) || age > RECLAIM_STALE_MS
  if (!stale) {
    return false
  }
  // Move the stale lock aside and verify its token before discarding, so two waiters reclaiming
  // the same stale lock never remove a fresh lock the other just created.
  const aside = `${lockPath}.stale-${randomBytes(6).toString('hex')}`
  try {
    await rename(lockPath, aside)
  } catch {
    return false
  }
  const moved = await readSlot(aside)
  const replacedByOther =
    moved !== undefined &&
    moved !== 'unreadable' &&
    (existing === 'unreadable' || moved.token !== existing.token)
  if (replacedByOther) {
    await link(aside, lockPath).catch(() => {})
    await rm(aside, { force: true })
    return false
  }
  await rm(aside, { force: true })
  return tryTake(lockPath, holder)
}

// Frees slots whose holder process is gone, or that stayed unreadable across two consecutive checks
// and are older than GARBAGE_AGE_MS. Re-checks under .reclaim.lock before deleting so a live slot
// is never moved or removed. Returns whether at least one slot was freed.
async function reclaimStaleOrGarbage(
  dir: string,
  max: number,
  seenUnreadable: Set<string>
): Promise<boolean> {
  const deadCandidates: string[] = []
  const garbageCandidates = new Set<string>()

  for (let n = 0; n < max; n++) {
    const path = join(dir, `slot-${n}`)
    const slot = await readSlot(path)
    if (slot === 'unreadable') {
      if (seenUnreadable.has(path)) {
        seenUnreadable.delete(path)
        garbageCandidates.add(path)
      } else {
        seenUnreadable.add(path)
      }
      continue
    }
    seenUnreadable.delete(path)
    if (slot && !processAlive(slot.pid)) {
      deadCandidates.push(path)
    }
  }

  if (deadCandidates.length === 0 && garbageCandidates.size === 0) {
    return false
  }

  const lockPath = join(dir, RECLAIM_LOCK)
  const reclaimHolder: Holder = { pid: process.pid, token: randomBytes(12).toString('hex') }
  if (!(await tryAcquireReclaimLock(lockPath, reclaimHolder))) {
    return false
  }
  let freed = false
  try {
    for (const path of [...deadCandidates, ...garbageCandidates]) {
      const current = await readSlot(path)
      if (current === undefined) {
        continue
      }
      if (current === 'unreadable') {
        const age = await fileAgeMs(path)
        if (garbageCandidates.has(path) && age !== undefined && age >= GARBAGE_AGE_MS) {
          await rm(path, { force: true })
          freed = true
        }
      } else if (!processAlive(current.pid)) {
        await rm(path, { force: true })
        freed = true
      }
    }
  } finally {
    await release(lockPath, reclaimHolder)
  }
  return freed
}

// Runs task while holding one of `max` slots in `dir`; waits for a free one first. max 0 (or less)
// means no limit. Esc (signal) stops the waiting at once and throws "Cancelled."; the task itself
// gets the signal through its own code.
export async function withExtractionSlot<T>(
  dir: string,
  max: number,
  signal: AbortSignal | undefined,
  task: () => Promise<T>
): Promise<T> {
  if (max <= 0) {
    return task()
  }
  await mkdir(dir, { recursive: true })
  const holder: Holder = { pid: process.pid, token: randomBytes(12).toString('hex') }
  const seenUnreadable = new Set<string>()
  let taken: string | undefined

  while (taken === undefined) {
    if (signal?.aborted) {
      throw new Error('Cancelled.')
    }
    for (let n = 0; n < max; n++) {
      const path = join(dir, `slot-${n}`)
      if (await tryTake(path, holder)) {
        taken = path
        break
      }
    }
    if (taken !== undefined) {
      break
    }
    if (await reclaimStaleOrGarbage(dir, max, seenUnreadable)) {
      continue
    }
    try {
      await sleep(POLL_MS, undefined, { signal })
    } catch {
      throw new Error('Cancelled.')
    }
  }

  // Aborted while the slot was taken: give it back without starting the task.
  if (signal?.aborted) {
    await release(taken, holder)
    throw new Error('Cancelled.')
  }
  try {
    return await task()
  } finally {
    await release(taken, holder)
    await cleanStaleTempFiles(dir)
  }
}

// Removes .tmp-* and .stale-* files left behind by crashed processes once they are older than
// TEMP_STALE_MS; recent files belong to active processes and are left alone.
async function cleanStaleTempFiles(dir: string): Promise<void> {
  const names = await readdir(dir).catch(() => [])
  for (const name of names) {
    if (!TEMP_FILE_PATTERN.test(name)) {
      continue
    }
    const path = join(dir, name)
    const age = await fileAgeMs(path)
    if (age !== undefined && age >= TEMP_STALE_MS) {
      await rm(path, { force: true }).catch(() => {})
    }
  }
}

// Removes the slot file only if it is still this call's (a reclaim may have replaced it).
async function release(path: string, holder: Holder): Promise<void> {
  if ((await readHolder(path))?.token === holder.token) {
    await rm(path, { force: true })
  }
}
