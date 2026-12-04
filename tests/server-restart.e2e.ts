import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { CharacterCard, RecoverableBackup, WorkspaceCounts } from '../src/shared/types'
import { EventLog, invoke, startServer, type RunningServer } from './support/server-harness'

// Restarting the server process the way the desktop app relaunches itself, against the built
// server bundle (`pnpm run test:server`):
//  - backup:restore → app.relaunch() + app.exit(0) → clients get `nais:restarting`, the streams
//    end and the process exits with 0; started again, it serves the restored database
//  - scripts/run-server.mjs starts the server again by itself after such an exit
//  - SIGTERM / SIGINT go through the normal quit path and exit with 0
//
// The backup restored here is a snapshot of the workspace written next to the app's own backups
// (backups/auto-*.db) while the server is stopped, as the app's periodic snapshot would be.

const root = resolve(__dirname, '..')
const electron = createRequire(join(root, 'package.json'))('electron') as unknown as string
const SIGNAL_ON_STDIN = join(root, 'tests', 'support', 'signal-on-stdin.mjs')
const dirs: string[] = []

function newDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nais3-server-restart-'))
  dirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

/** VACUUM INTO, run in Electron's Node mode (its better-sqlite3 build). */
function snapshot(database: string, copy: string): void {
  const result = spawnSync(
    electron,
    [join(root, 'tests', 'support', 'sqlite-snapshot.mjs'), database, copy],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf-8'
    }
  )
  if (result.status !== 0) throw new Error(`snapshot failed: ${result.stderr || result.error}`)
}

async function names(base: string): Promise<string[]> {
  const list = await invoke<{ items: CharacterCard[] }>(base, 'chars:list')
  return list.items.map((card) => card.name).sort()
}

async function health(base: string): Promise<{ ok: boolean; bootId?: string }> {
  const response = await fetch(`${base}/healthz`)
  return (await response.json()) as { ok: boolean; bootId?: string }
}

type BackupList = { items: RecoverableBackup[]; current: WorkspaceCounts }

/** A workspace with character A, an auto snapshot of it, and then character B added. */
async function workspaceWithBackup(dataDir: string): Promise<string> {
  const first = await startServer(dataDir)
  try {
    await invoke(first.base, 'chars:create', { name: 'Alpha in backup', folderId: null })
  } finally {
    await first.stop()
  }
  const backups = join(dataDir, 'app', 'backups')
  mkdirSync(backups, { recursive: true })
  const id = 'auto-20261205-000000.db'
  snapshot(join(dataDir, 'app', 'nais3.db'), join(backups, id))
  return `backups/${id}`
}

describe('server restart after backup:restore', () => {
  it('announces the restart, ends the streams, exits with 0, and comes back restored', async () => {
    const dataDir = newDataDir()
    const backupId = await workspaceWithBackup(dataDir)

    const server: RunningServer = await startServer(dataDir)
    let events: EventLog | undefined
    try {
      await invoke(server.base, 'chars:create', { name: 'Beta after backup', folderId: null })
      expect(await names(server.base)).toEqual(['Alpha in backup', 'Beta after backup'])

      events = await EventLog.open(server.base, 'restart-test')
      const hello = await events.waitFor<{ bootId: string }>('nais:hello', () => true, 5000)
      const before = await health(server.base)
      expect(before.ok).toBe(true)
      expect(before.bootId).toBe(hello.bootId)

      const list = await invoke<BackupList>(server.base, 'backup:listRecoverable')
      expect(list.items.map((item) => item.id)).toContain(backupId)

      const answer = await invoke(server.base, 'backup:restore', { id: backupId })
      expect(answer).toEqual({ restarting: true })

      const restarting = await events.waitFor<{ bootId: string }>(
        'nais:restarting',
        () => true,
        5000
      )
      expect(restarting.bootId).toBe(hello.bootId)
      const code = await server.waitForExit()
      expect(code).toBe(0)
      expect(server.output()).toContain('restart requested')
      // The stream was ended by the server, not cut by the test
      await events.close()
    } finally {
      await events?.close()
      await server.stop()
    }

    // What the container's restart policy does
    const again = await startServer(dataDir)
    try {
      expect(await names(again.base)).toEqual(['Alpha in backup'])
      const after = await health(again.base)
      expect(after.ok).toBe(true)
      expect(after.bootId).toBeTruthy()
      const newEvents = await EventLog.open(again.base, 'restart-test-2')
      try {
        const hello = await newEvents.waitFor<{ bootId: string }>('nais:hello', () => true, 5000)
        expect(hello.bootId).toBe(after.bootId)
      } finally {
        await newEvents.close()
      }
      // The state replaced by the restore is kept as a backup of its own
      const list = await invoke<BackupList>(again.base, 'backup:listRecoverable')
      expect(list.items.some((item) => item.kind === 'restore')).toBe(true)
    } finally {
      await again.stop()
    }
  }, 120_000)
})

describe('scripts/run-server.mjs without a supervisor', () => {
  it('starts the server again after a restart it asked for', async () => {
    const dataDir = newDataDir()
    const backupId = await workspaceWithBackup(dataDir)
    const child: ChildProcess = spawn(
      process.execPath,
      [join(root, 'scripts', 'run-server.mjs'), '--preload', 'tests/support/fake-nai.mjs'],
      {
        cwd: root,
        env: {
          ...process.env,
          NAIS_DATA_DIR: dataDir,
          NAIS_PORT: '0',
          NAIS_HOST: '127.0.0.1',
          NAIS_STATIC_DIR: join(dataDir, 'no-client'),
          NAIS_SECRET_KEY: undefined
        },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    )
    let log = ''
    child.stdout?.on('data', (data: Buffer) => (log += data.toString()))
    child.stderr?.on('data', (data: Buffer) => (log += data.toString()))
    const listening = (): string[] =>
      [...log.matchAll(/listening on (http:\/\/[^\s]+)/g)].map((match) => match[1])
    async function waitFor(check: () => boolean, what: string, timeoutMs = 30_000): Promise<void> {
      const deadline = Date.now() + timeoutMs
      while (!check()) {
        if (child.exitCode !== null)
          throw new Error(`run-server exited (${child.exitCode}):\n${log}`)
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}:\n${log}`)
        await new Promise((wake) => setTimeout(wake, 100))
      }
    }
    try {
      await waitFor(() => listening().length >= 1, 'the first start')
      const first = listening()[0]
      await invoke(first, 'chars:create', { name: 'Beta after backup', folderId: null })
      expect(await invoke(first, 'backup:restore', { id: backupId })).toEqual({ restarting: true })

      await waitFor(() => listening().length >= 2, 'the second start')
      expect(log).toContain('the server asked for a restart; starting it again')
      expect(child.exitCode).toBeNull()
      const second = listening()[1]
      expect(await names(second)).toEqual(['Alpha in backup'])
    } finally {
      // Ends run-server and the server it started
      if (child.exitCode === null) {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'])
        } else child.kill('SIGTERM')
      }
      await new Promise((resolveExit) =>
        child.exitCode !== null ? resolveExit(undefined) : child.once('exit', resolveExit)
      )
    }
  }, 120_000)
})

describe('server shutdown on signals', () => {
  it.each(['SIGTERM', 'SIGINT'])(
    'quits through the normal path on %s: streams end, exit code 0',
    async (signal) => {
      const dataDir = newDataDir()
      const server = await startServer(dataDir, { preload: [SIGNAL_ON_STDIN], stdin: true })
      const events = await EventLog.open(server.base, 'signal-test')
      try {
        await events.waitFor('nais:hello', () => true, 5000)
        server.send(signal)
        expect(await server.waitForExit()).toBe(0)
        // A plain shutdown is not announced as a restart
        expect(events.of('nais:restarting')).toEqual([])
        expect(server.output()).not.toContain('restart requested')
        // closeDb() ran: SQLite checkpoints and removes the write-ahead log on a clean close
        const wal = join(dataDir, 'app', 'nais3.db-wal')
        expect(existsSync(wal) ? statSync(wal).size : 0).toBe(0)
      } finally {
        await events.close()
        await server.stop()
      }
      const again = await startServer(dataDir)
      try {
        expect((await health(again.base)).ok).toBe(true)
      } finally {
        await again.stop()
      }
    },
    60_000
  )
})
