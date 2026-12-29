import { sameValue } from '../lib/list-merge'

// Edits this page sent but got no answer for (the phone slept, the network dropped). The page keeps
// showing them, so without this they would be lost, or saved over newer work from another device by
// the next edit. When the server answers again each one is compared with what the server has now:
//   same as the edit                      it did arrive, only the answer was lost
//   same as before the edit               nobody else touched it: it is sent again
//   anything else                         another device changed it meanwhile: that one stays
// The comparison is per field, so an edit of a prompt survives a change of the same card's name.

type Fields = Record<string, unknown>
type Send = (channel: string, request: unknown) => Promise<unknown>

const MAIN_PARAMS = 'settings:main_params'
/** Belong together with main_params: which preset it is and how the prompt is split */
const WITH_MAIN_PARAMS = new Set(['settings:prompt_preset_active', 'settings:prompt_split_enabled'])
const SETTINGS = new Set([MAIN_PARAMS, ...WITH_MAIN_PARAMS, 'settings:scene_casts'])
const CARDS = new Set(['promptPresets', 'chars', 'frags', 'vibes', 'crefs', 'scenes'])
/** Requests still without an answer after this long are taken as failed */
const SETTLE_MS = 3000

function parseFields(text: string): Fields {
  try {
    const value = JSON.parse(text) as unknown
    return typeof value === 'object' && value !== null ? (value as Fields) : {}
  } catch {
    return {}
  }
}

function settingFields(key: string, value: unknown): Fields {
  if (key !== MAIN_PARAMS) return { value }
  return typeof value === 'string' ? parseFields(value) : {}
}

/** The kept value an invoke writes, and the fields it writes; null when it is not one of ours */
function writeOf(channel: string, request: unknown): { key: string; fields: Fields } | null {
  if (typeof request !== 'object' || request === null) return null
  if (channel === 'settings:set') {
    const { key, value } = request as { key?: unknown; value?: unknown }
    const name = `settings:${String(key)}`
    return SETTINGS.has(name) ? { key: name, fields: settingFields(name, value) } : null
  }
  const [namespace, action] = channel.split(':')
  if (action !== 'update' || !CARDS.has(namespace)) return null
  const { id, patch } = request as { id?: unknown; patch?: unknown }
  if (typeof id !== 'number' || typeof patch !== 'object' || patch === null) return null
  // As the server gets it: without undefined fields, at any depth
  return { key: `${namespace}:${id}`, fields: JSON.parse(JSON.stringify(patch)) as Fields }
}

interface Write {
  key: string
  fields: Fields
  seq: number
  settled: Promise<void>
  settle: () => void
}

interface Unsaved {
  fields: Fields
  /** What the server had in those fields before the edit; null when this page never knew */
  base: Fields | null
}

export interface TrackedWrite {
  saved: () => void
  unreachable: () => void
  /** The server answered with an error: sending it again would not help */
  refused: () => void
}

export class UnsavedEdits {
  /** What the server is known to have: from its lists and from writes it confirmed */
  private readonly known = new Map<string, Fields>()
  private readonly unsaved = new Map<string, Unsaved>()
  private readonly inFlight = new Set<Write>()
  /** The newest write of each field; an older one that fails late must not come back */
  private readonly newest = new Map<string, number>()
  /** The newest confirmed write of each field */
  private readonly confirmed = new Map<string, number>()
  private seq = 0

  get size(): number {
    return this.unsaved.size
  }

  /** Writes still waiting for an answer */
  get pending(): number {
    return this.inFlight.size
  }

  /** Call before sending; null when the invoke writes nothing that is tracked here */
  begin(channel: string, request: unknown): TrackedWrite | null {
    const target = writeOf(channel, request)
    if (!target) return null
    let settle = (): void => undefined
    const settled = new Promise<void>((resolve) => (settle = resolve))
    const write: Write = { ...target, seq: ++this.seq, settled, settle }
    for (const field of Object.keys(write.fields)) {
      this.newest.set(`${write.key}/${field}`, write.seq)
    }
    this.inFlight.add(write)
    const done = (): void => {
      this.inFlight.delete(write)
      write.settle()
    }
    return {
      saved: () => {
        done()
        this.confirm(write)
        this.forget(write)
      },
      unreachable: () => {
        // Already given up on in flush()
        if (this.inFlight.has(write)) this.keep(write)
        done()
      },
      refused: () => {
        done()
        this.forget(write)
      }
    }
  }

  /** Remembers what the server has, from the answers of reads */
  learn(channel: string, request: unknown, result: unknown): void {
    if (channel === 'settings:get') {
      const key = `settings:${String((request as { key?: unknown } | undefined)?.key)}`
      if (SETTINGS.has(key)) {
        this.known.set(key, settingFields(key, (result as { value?: unknown } | null)?.value))
      }
      return
    }
    const [namespace, action] = channel.split(':')
    if (action !== 'list' || !CARDS.has(namespace)) return
    const items = (result as { items?: unknown } | null)?.items
    if (!Array.isArray(items)) return
    for (const item of items as Fields[]) this.known.set(`${namespace}:${String(item.id)}`, item)
  }

  /** Settles every unsaved edit with the server. Throws when `send` does; the rest is kept. */
  async flush(send: Send, settleMs = SETTLE_MS): Promise<void> {
    await this.settleInFlight(settleMs)
    if (this.unsaved.size === 0) return
    const read = this.reader(send)
    let mainParamsLost = false
    // main_params first: what belongs to it follows its outcome
    const keys = [...this.unsaved.keys()].sort(
      (a, b) => Number(b === MAIN_PARAMS) - Number(a === MAIN_PARAMS)
    )
    for (const key of keys) {
      const now = await read(key)
      const entry = this.unsaved.get(key)
      if (!entry) continue // saved by a newer edit while reading
      const again: Fields = {}
      let lost = false
      for (const [field, value] of Object.entries(entry.fields)) {
        const current = now?.[field] ?? null
        if (now === null || sameValue(current, value ?? null)) continue
        if (!entry.base || sameValue(current, entry.base[field] ?? null)) again[field] = value
        // A random seed drawn by a generation elsewhere is nobody's edit
        else if (key !== MAIN_PARAMS || field !== 'seed') lost = true
      }
      if (key === MAIN_PARAMS) {
        // Half of a prompt from here and half from there would be neither
        if (lost) mainParamsLost = true
      } else if (mainParamsLost && WITH_MAIN_PARAMS.has(key)) lost = true
      if (lost) console.warn(`nais: ${key} was changed on another device; keeping that one`)
      const whole = key === MAIN_PARAMS || key.startsWith('settings:')
      if (Object.keys(again).length > 0 && !(lost && whole)) {
        await this.sendAgain(send, key, again, now)
      }
      if (this.unsaved.get(key) === entry) this.unsaved.delete(key)
    }
  }

  private async sendAgain(send: Send, key: string, fields: Fields, now: Fields | null): Promise<void> {
    const at = key.indexOf(':')
    const [namespace, rest] = [key.slice(0, at), key.slice(at + 1)]
    if (namespace !== 'settings') {
      await send(`${namespace}:update`, { id: Number(rest), patch: fields })
    } else {
      const value = key === MAIN_PARAMS ? JSON.stringify({ ...now, ...fields }) : fields.value
      await send('settings:set', { key: rest, value })
    }
  }

  /** What the server has now, or null when it is gone; each list is read once */
  private reader(send: Send): (key: string) => Promise<Fields | null> {
    const lists = new Map<string, Promise<unknown>>()
    return async (key) => {
      const at = key.indexOf(':')
      const [namespace, rest] = [key.slice(0, at), key.slice(at + 1)]
      if (namespace === 'settings') {
        const { value } = (await send('settings:get', { key: rest })) as { value: unknown }
        return settingFields(key, value)
      }
      if (namespace === 'scenes') {
        const { scene } = (await send('scenes:get', { id: Number(rest) })) as {
          scene: Fields | null
        }
        return scene
      }
      const list = lists.get(namespace) ?? send(`${namespace}:list`, undefined)
      lists.set(namespace, list)
      const { items } = (await list) as { items: Fields[] }
      return items.find((item) => item.id === Number(rest)) ?? null
    }
  }

  private async settleInFlight(settleMs: number): Promise<void> {
    if (this.inFlight.size === 0) return
    const writes = [...this.inFlight]
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.all(writes.map((write) => write.settled)),
      new Promise((resolve) => (timer = setTimeout(resolve, settleMs)))
    ])
    clearTimeout(timer)
    for (const write of writes) {
      if (!this.inFlight.delete(write)) continue
      this.keep(write)
    }
  }

  private confirm(write: Write): void {
    // main_params is always written whole: a field missing in it is gone
    const known = write.key === MAIN_PARAMS ? {} : { ...this.known.get(write.key) }
    for (const [field, value] of Object.entries(write.fields)) {
      const id = `${write.key}/${field}`
      // The answer to an older write that arrives after a newer one's says nothing new
      if ((this.confirmed.get(id) ?? 0) > write.seq) return
      this.confirmed.set(id, write.seq)
      known[field] = value
    }
    this.known.set(write.key, known)
  }

  private keep(write: Write): void {
    const known = this.known.get(write.key)
    const entry = this.unsaved.get(write.key)
    const fields = Object.entries(write.fields).filter(
      ([field]) => this.newest.get(`${write.key}/${field}`) === write.seq
    )
    if (fields.length === 0) return
    this.unsaved.set(write.key, {
      fields: { ...entry?.fields, ...Object.fromEntries(fields) },
      base: entry ? entry.base : known ? { ...known } : null
    })
  }

  /** The fields of a finished write are settled, unless a newer edit of them is what failed */
  private forget(write: Write): void {
    const entry = this.unsaved.get(write.key)
    if (!entry) return
    const left = Object.entries(entry.fields).filter(
      ([field]) =>
        !(field in write.fields) || this.newest.get(`${write.key}/${field}`) !== write.seq
    )
    if (left.length === 0) this.unsaved.delete(write.key)
    else this.unsaved.set(write.key, { ...entry, fields: Object.fromEntries(left) })
  }
}
