// Single sync loop shared by the launchd runner and the plugin worker (whichever holds the lock).
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, watch, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { userIdleMs } from './idle.mjs'
import { createOrcaBridge } from './orca-bridge.mjs'
import { restoreIfRebooted, takeSnapshot } from './restore.mjs'
import { spinLocal } from './scan.mjs'
import { createSyncEngine, loadConfig } from './sync.mjs'

const ROOT = process.env.ORCA_TMUX_HOME || join(homedir(), '.orca-tmux')
const LOCK = join(ROOT, 'runner.lock')
const CONTROL_DIR = join(ROOT, 'control')
// Pausing persists across runner restarts (login, crash) until resumed.
const PAUSED = join(ROOT, 'paused')
// Local tmux layout and agent conversations, for rebuilding tmux after a reboot (lib/restore.mjs).
const SNAPSHOT = join(ROOT, 'snapshot.json')
const SNAPSHOT_EVERY_MS = 30_000

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

export function lockOwner() {
  try {
    const pid = Number(readFileSync(LOCK, 'utf8'))
    return pid && isAlive(pid) ? pid : null
  } catch {
    return null
  }
}

function tryLock() {
  const owner = lockOwner()
  if (owner && owner !== process.pid) {
    return false
  }
  mkdirSync(ROOT, { recursive: true })
  writeFileSync(LOCK, String(process.pid))
  return true
}

// Commands from the plugin reach whichever process runs the loop through small files.
export function sendControl(action, payload = {}) {
  mkdirSync(CONTROL_DIR, { recursive: true })
  writeFileSync(join(CONTROL_DIR, `${Date.now()}-${process.pid}.json`), JSON.stringify({ action, ...payload }))
}

function drainControl() {
  let names = []
  try {
    names = readdirSync(CONTROL_DIR).sort()
  } catch {
    return []
  }
  const messages = []
  for (const name of names) {
    const path = join(CONTROL_DIR, name)
    try {
      messages.push(JSON.parse(readFileSync(path, 'utf8')))
    } catch {
      // ignore partial writes; removed below
    }
    rmSync(path, { force: true })
  }
  return messages
}

export function startLoop({ cli, env, log, notify }) {
  if (!tryLock()) {
    return null
  }
  const bridge = createOrcaBridge({ env, log })
  const engine = createSyncEngine({ cli, bridge, env, log, notify })
  let stopped = false
  let nextTickAt = 0
  let runningCheckedAt = 0
  let lastProbeAt = 0
  let healthWrittenAt = 0
  // Away from the keyboard (idleAfterSec): probes slow down, and speed up at the first input.
  let away = false
  let idleCheckedAt = 0
  const checkIdle = () => {
    idleCheckedAt = Date.now()
    const after = loadConfig().idleAfterSec ?? 120
    void userIdleMs().then((ms) => {
      const now = after > 0 && ms !== null && ms > after * 1000
      if (now !== away) {
        away = now
        log(away ? 'away from the keyboard: checking tabs once a second' : 'back: checking tabs four times a second')
      }
    })
  }
  // tmux hooks touch ROOT/trigger when windows, panes or sessions change: sync at once.
  let watcher = null
  try {
    watcher = watch(ROOT, (_event, name) => {
      if (name === 'trigger' || name === null) {
        nextTickAt = 0
      } else if (name === 'focus') {
        engine.focusFromTmux().catch(() => {}) // a pane picked in an Orca tab: its own tab, now
      }
    })
  } catch (err) {
    log(`cannot watch ${ROOT}: ${err.message}`)
  }

  const handle = async (message) => {
    switch (message.action) {
      case 'pause':
        writeFileSync(PAUSED, '')
        log('paused')
        return
      case 'resume':
        rmSync(PAUSED, { force: true })
        log('resumed')
        break
      case 'reopen-closed':
        engine.reopenDismissed()
        break
      case 'new-window':
        if (!(await engine.newWindow(message.displayName ?? ''))) {
          void notify('tmux', 'Focus a tmux session card first.')
        }
        break
    }
    nextTickAt = 0
  }

  let snapshotAt = 0
  let spunAt = 0
  const run = async () => {
    // Before the first pass: an empty tmux after a reboot is rebuilt, so its cards are kept.
    const ids = await restoreIfRebooted(SNAPSHOT, { log, config: loadConfig() }).catch((err) => log(`restore failed: ${err.message}`))
    if (ids) {
      engine.remapLocal(ids)
    }
    while (!stopped) {
      if (lockOwner() !== process.pid) {
        log('lost runner lock; stopping')
        break
      }
      for (const message of drainControl()) {
        await handle(message).catch((err) => log(`control ${message.action} failed: ${err.message}`))
      }
      if (!existsSync(PAUSED) && Date.now() >= nextTickAt) {
        nextTickAt = Date.now() + Math.max(2, loadConfig().intervalSec) * 1000
        // Orca's runtime file names a live process: a file read. Without it (older CLI wrapper),
        // `orca status` starts a process: asked at most every 30s while Orca is up.
        let running = cli.runtimeId ? cli.runtimeId() !== null : Date.now() - runningCheckedAt < 30_000
        if (!running && !cli.runtimeId && (running = await cli.isRunning())) {
          runningCheckedAt = Date.now()
        }
        if (running) {
          const tickStart = Date.now()
          const result = await engine.tick().catch((err) => {
            runningCheckedAt = 0
            log(`tick failed: ${err.message}`)
          })
          if (existsSync(join(ROOT, 'timing'))) {
            log(`tick ${Date.now() - tickStart}ms${result?.soon ? ' (follow-up)' : ''}`)
          }
          // For `tmux-agents doctor`: written at most every 10s.
          if (Date.now() - healthWrittenAt > 10_000) {
            healthWrittenAt = Date.now()
            try {
              writeFileSync(join(ROOT, 'health.json'), JSON.stringify({ at: Date.now(), pid: process.pid, hosts: engine.health() }))
            } catch {}
          }
          if (result?.soon) {
            nextTickAt = Math.min(nextTickAt, Date.now() + (result.soonMs ?? 1000)) // a new tab settling: look again soon
          }
        }
      }
      if (loadConfig().restore !== false && Date.now() - snapshotAt >= SNAPSHOT_EVERY_MS) {
        snapshotAt = Date.now()
        await takeSnapshot(SNAPSHOT).catch((err) => log(`tmux snapshot failed: ${err.message}`))
      }
      // Every second: turn the spinner of working agent titles here (SSH hosts: their relay helper).
      if (!existsSync(PAUSED) && Date.now() - spunAt >= 1000) {
        spunAt = Date.now()
        void spinLocal()
      }
      if (Date.now() - idleCheckedAt >= 2000) {
        checkIdle()
      }
      // Four times a second between passes (once when away): a tab opened or closed in Orca ("+")
      // wakes the loop.
      if (!existsSync(PAUSED) && Date.now() - lastProbeAt >= (away ? 1000 : 250) && nextTickAt - Date.now() > 200) {
        lastProbeAt = Date.now()
        if (await engine.probe({ slow: away }).catch(() => false)) {
          nextTickAt = 0
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  void run()

  return {
    stop() {
      stopped = true
      watcher?.close()
      bridge.close()
      if (lockOwner() === process.pid) {
        rmSync(LOCK, { force: true })
      }
    }
  }
}
