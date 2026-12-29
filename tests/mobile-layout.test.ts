// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { QueueStatus, GenerationRequest } from '@shared/types'
import type { NaisApi } from '../src/preload/index'
import {
  bindMobileTabFollow,
  hasNewQueueItems,
  tabAfterGenerationStart,
  tabForKey
} from '../src/renderer/src/lib/mobile-tabs'
import { DEFAULT_REQUEST, useGenerationStore } from '../src/renderer/src/stores/generation-store'
import { useLayoutStore } from '../src/renderer/src/stores/layout-store'

const queue = (...items: [string, string][]): QueueStatus => ({
  items: items.map(([id, state]) => ({
    id,
    state: state as QueueStatus['items'][number]['state'],
    request: DEFAULT_REQUEST as GenerationRequest
  })),
  running: true,
  delayMs: 0
})

beforeEach(() => {
  window.nais = { invoke: vi.fn(async () => undefined), on: () => () => {} } as unknown as NaisApi
  useLayoutStore.setState({ mobileTab: 'prompt', centerMode: 'main' })
  useGenerationStore.setState({ queue: null, source: null })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('mobile tabs', () => {
  it('detects newly queued work but not progress on existing items', () => {
    expect(hasNewQueueItems(null, queue(['a', 'pending']))).toBe(true)
    expect(hasNewQueueItems(queue(['a', 'pending']), queue(['a', 'generating']))).toBe(false)
    expect(
      hasNewQueueItems(queue(['a', 'generating']), queue(['a', 'generating'], ['b', 'pending']))
    ).toBe(true)
    expect(hasNewQueueItems(queue(['a', 'generating']), queue(['a', 'done']))).toBe(false)
    expect(hasNewQueueItems(null, queue(['old', 'done']))).toBe(false)
    expect(hasNewQueueItems(queue(['a', 'pending']), null)).toBe(false)
  })

  it('only leaves the prompt tab when a generation starts there', () => {
    expect(tabAfterGenerationStart('prompt', 'main')).toBe('result')
    expect(tabAfterGenerationStart('prompt', 'scene')).toBe('more')
    expect(tabAfterGenerationStart('history', 'main')).toBeNull()
    expect(tabAfterGenerationStart('more', 'scene')).toBeNull()
  })

  it('moves through tabs with arrow, Home and End keys and wraps around', () => {
    expect(tabForKey('prompt', 'ArrowRight')).toBe('result')
    expect(tabForKey('more', 'ArrowRight')).toBe('prompt')
    expect(tabForKey('prompt', 'ArrowLeft')).toBe('more')
    expect(tabForKey('history', 'Home')).toBe('prompt')
    expect(tabForKey('result', 'End')).toBe('more')
    expect(tabForKey('result', 'Enter')).toBeNull()
  })
})

describe('mobile tab follow', () => {
  it('shows the result tab when a generation is queued from the prompt tab', () => {
    const off = bindMobileTabFollow()
    useGenerationStore.setState({ queue: queue(['job', 'pending']) })
    expect(useLayoutStore.getState().mobileTab).toBe('result')
    off()
  })

  it('does not steal the screen when work is queued while another tab is open', () => {
    const off = bindMobileTabFollow()
    useLayoutStore.setState({ mobileTab: 'history' })
    useGenerationStore.setState({ queue: queue(['job', 'pending']) })
    expect(useLayoutStore.getState().mobileTab).toBe('history')
    off()
  })

  it('sends scene generation started from the prompt tab to the scene screen', () => {
    useLayoutStore.setState({ centerMode: 'scene', mobileTab: 'prompt' })
    const off = bindMobileTabFollow()
    // 셸을 처음 띄울 때 다른 모드면 그 화면이 있는 '더보기'로 맞춘다
    expect(useLayoutStore.getState().mobileTab).toBe('more')
    useLayoutStore.setState({ mobileTab: 'prompt' })
    useGenerationStore.setState({ queue: queue(['scene-job', 'pending']) })
    expect(useLayoutStore.getState().mobileTab).toBe('more')
    off()
  })

  it('opens the more tab when another mode is opened from a menu', () => {
    const off = bindMobileTabFollow()
    useLayoutStore.setState({ mobileTab: 'history' })
    useLayoutStore.getState().setCenterMode('director')
    expect(useLayoutStore.getState().mobileTab).toBe('more')
    off()
  })

  it('returns to the prompt tab when an I2I source is chosen', () => {
    const off = bindMobileTabFollow()
    useLayoutStore.setState({ mobileTab: 'history' })
    useGenerationStore.setState({
      source: { imageBase64: 'x', width: 64, height: 64 } as never
    })
    expect(useLayoutStore.getState().mobileTab).toBe('prompt')
    off()
  })

  it('stops following after unbinding', () => {
    const off = bindMobileTabFollow()
    off()
    useGenerationStore.setState({ queue: queue(['late', 'pending']) })
    expect(useLayoutStore.getState().mobileTab).toBe('prompt')
  })
})
