import { describe, expect, it } from 'vitest'
import { UnsavedEdits } from '../src/renderer/src/server-client/unsaved-edits'

// Edits that got no answer, against a server another device may have changed meanwhile.

type Card = { id: number; [field: string]: unknown }

function world(): {
  settings: Record<string, string | null>
  chars: Card[]
  sent: { channel: string; request: unknown }[]
  send: (channel: string, request: unknown) => Promise<unknown>
  edits: UnsavedEdits
  read: () => Promise<void>
  lose: (channel: string, request: unknown) => void
} {
  const settings: Record<string, string | null> = {
    main_params: JSON.stringify({ prompt: 'base', negativePrompt: 'neg', seed: 1 }),
    prompt_preset_active: '1'
  }
  const chars: Card[] = [{ id: 7, name: 'Miku', prompt: 'girl' }]
  const sent: { channel: string; request: unknown }[] = []
  const edits = new UnsavedEdits()
  const send = async (channel: string, request: unknown): Promise<unknown> => {
    const { key, value, id, patch } = (request ?? {}) as Record<string, never>
    if (channel === 'settings:get') return { value: settings[key] ?? null }
    if (channel === 'chars:list') return { items: structuredClone(chars) }
    sent.push({ channel, request })
    if (channel === 'settings:set') settings[key] = value
    if (channel === 'chars:update') Object.assign(chars.find((c) => c.id === id) ?? {}, patch)
    return undefined
  }
  return {
    settings,
    chars,
    sent,
    send,
    edits,
    // What the page reads when it starts
    async read() {
      for (const key of ['main_params', 'prompt_preset_active']) {
        edits.learn('settings:get', { key }, await send('settings:get', { key }))
      }
      edits.learn('chars:list', undefined, await send('chars:list', undefined))
    },
    lose: (channel, request) => edits.begin(channel, request)?.unreachable()
  }
}

const main = (patch: object): { key: string; value: string } => ({
  key: 'main_params',
  value: JSON.stringify({ prompt: 'base', negativePrompt: 'neg', seed: 1, ...patch })
})

describe('edits the server did not answer to', () => {
  it('sends them again when nobody else changed the same thing', async () => {
    const w = world()
    await w.read()
    w.lose('settings:set', main({ prompt: 'mine' }))
    w.lose('chars:update', { id: 7, patch: { prompt: 'girl, mine' } })
    // Another device renamed the card and generated (new seed): neither is the same thing
    w.chars[0].name = 'Renamed'
    w.settings.main_params = main({ seed: 99 }).value

    await w.edits.flush(w.send)

    expect(JSON.parse(w.settings.main_params!)).toEqual({
      prompt: 'mine',
      negativePrompt: 'neg',
      seed: 99
    })
    expect(w.chars[0]).toEqual({ id: 7, name: 'Renamed', prompt: 'girl, mine' })
    expect(w.edits.size).toBe(0)
  })

  it('leaves what another device wrote meanwhile, with the active preset that goes with it', async () => {
    const w = world()
    await w.read()
    w.lose('settings:set', { key: 'prompt_preset_active', value: '2' })
    w.lose('settings:set', main({ prompt: 'mine' }))
    w.lose('chars:update', { id: 7, patch: { prompt: 'girl, mine' } })
    w.settings.main_params = main({ prompt: 'theirs' }).value
    w.chars[0].prompt = 'girl, theirs'

    await w.edits.flush(w.send)

    expect(w.sent).toEqual([])
    expect(w.edits.size).toBe(0)
  })

  it('sends nothing when the edit did arrive and only its answer was lost', async () => {
    const w = world()
    await w.read()
    w.lose('chars:update', { id: 7, patch: { prompt: 'girl, mine' } })
    w.chars[0].prompt = 'girl, mine'
    await w.edits.flush(w.send)
    expect(w.sent).toEqual([])
    expect(w.edits.size).toBe(0)
  })

  it('never brings back an older edit that fails after a newer one was saved', async () => {
    const w = world()
    await w.read()
    const older = w.edits.begin('chars:update', { id: 7, patch: { prompt: 'g' } })!
    const newer = w.edits.begin('chars:update', { id: 7, patch: { prompt: 'gi' } })!
    w.chars[0].prompt = 'gi'
    newer.saved()
    older.unreachable()
    await w.edits.flush(w.send)
    expect(w.sent).toEqual([])
    expect(w.chars[0].prompt).toBe('gi')
  })

  it('gives up on requests that hang and keeps edits when the server is gone again', async () => {
    const w = world()
    await w.read()
    const hanging = w.edits.begin('chars:update', { id: 7, patch: { prompt: 'girl, mine' } })!
    await expect(
      w.edits.flush(async () => {
        throw new Error('offline')
      }, 5)
    ).rejects.toThrow('offline')
    expect(w.edits.size).toBe(1)
    // The abandoned request ending now changes nothing
    hanging.unreachable()
    await w.edits.flush(w.send, 5)
    expect(w.chars[0].prompt).toBe('girl, mine')
  })

  it('ignores settings that belong to the page and invokes that write nothing kept', () => {
    const { edits } = world()
    expect(edits.begin('settings:set', { key: 'gen_delay_ms', value: '1' })).toBeNull()
    expect(edits.begin('chars:list', undefined)).toBeNull()
    expect(edits.begin('chars:delete', { id: 1 })).toBeNull()
  })
})
