// The web client's EventSource, replaced: tests hand `new FakeEventSource()` to createServerApi's
// createEventSource and fire events on it themselves.

type Listener = (event: MessageEvent) => void

export class FakeEventSource {
  /** Every source created in this test file; tests reset it before each test. */
  static instances: FakeEventSource[] = []
  readyState = 0
  closed = false
  private readonly listeners = new Map<string, Listener[]>()

  constructor(readonly url = '') {
    FakeEventSource.instances.push(this)
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  close(): void {
    this.closed = true
    this.readyState = 2
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.length ?? 0
  }

  /** Delivers `data` as the event's raw text, as the server stream would. */
  fire(type: string, data?: string): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data } as MessageEvent)
    }
  }

  fireJson(type: string, payload: unknown): void {
    this.fire(type, JSON.stringify(payload))
  }

  open(): void {
    this.readyState = 1
    this.fire('open')
  }
}
