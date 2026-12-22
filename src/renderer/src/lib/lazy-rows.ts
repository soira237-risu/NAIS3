/** 보이는 부분에서 이만큼(px) 떨어진 줄까지 미리 그려 둔다 — 빠르게 넘겨도 빈 칸이 보이지 않게 */
export const LAZY_MARGIN = 800
/** 목록이 감춰져 있어 위치를 잴 수 없을 때 먼저 그리는 줄 수 */
export const LAZY_FIRST_ROWS = 30

/** 멀어져도 지우지 않을 줄에 다는 표시 */
export const KEEP_ATTRIBUTE = 'data-keep'

export interface LazyRowEntry {
  /** 내용을 그릴지. entering은 이미 떠 있던 목록에 새로 생긴 줄이라 등장 애니메이션을 보일 때 */
  show: (near: boolean, entering: boolean) => void
}

export const ROW_HEIGHT_VAR = '--lazy-row-height'

export function setRowHeight(list: HTMLElement | null, px: number): void {
  list?.style.setProperty(ROW_HEIGHT_VAR, `${px}px`)
}

/** 가장 가까운 스크롤 상자. 없으면 null(창 전체) */
export function findScrollParent(el: Element): HTMLElement | null {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node)
    if (overflowY === 'auto' || overflowY === 'scroll') return node
  }
  return null
}

function isLaidOut(root: HTMLElement | null): boolean {
  return root ? root.clientHeight > 0 : window.innerHeight > 0
}

/**
 * 목록 하나의 줄 가운데 화면 가까이 있는 것만 내용을 그리게 한다 (components/lazy-row). 줄마다 자리만
 * 차지하는 상자는 늘 있으므로 스크롤 길이·위치·정렬 순서는 전부 그린 것과 같다.
 *
 * 새로 생긴 줄은 flush()가 화면에 그려지기 전에 바로 재고, 그 뒤의 스크롤·크기 변화는
 * IntersectionObserver가 알려 준다.
 */
export class LazyRowRegistry {
  private readonly rows = new Map<Element, LazyRowEntry>()
  private pending: HTMLElement[] = []
  private observer: IntersectionObserver | null = null
  private root: HTMLElement | null = null
  private started = false
  private list: HTMLElement | null = null

  add(el: HTMLElement, row: LazyRowEntry): () => void {
    this.rows.set(el, row)
    this.pending.push(el)
    this.observer?.observe(el)
    return () => {
      this.rows.delete(el)
      this.observer?.unobserve(el)
    }
  }

  /**
   * 마지막으로 부른 뒤에 생긴 줄 가운데 화면 가까이 있는 것을 그린다. 레이아웃 효과에서 부른다.
   * list에는 빈 줄의 높이(ROW_HEIGHT_VAR)를 단다
   */
  flush(list: HTMLElement | null, restoreScroll?: () => number): void {
    this.list = list
    const added = this.pending.filter((el) => this.rows.has(el))
    this.pending = []
    if (added.length === 0) return
    this.observe(added[0])
    const { root } = this
    if (root && restoreScroll && root.scrollTop === 0) {
      const top = restoreScroll()
      if (top > 0) root.scrollTop = top
    }
    const entering = this.started
    this.started = true
    if (!isLaidOut(root)) {
      for (const el of added.slice(0, LAZY_FIRST_ROWS)) this.rows.get(el)?.show(true, entering)
      return
    }
    const view = root?.getBoundingClientRect()
    const top = (view?.top ?? 0) - LAZY_MARGIN
    const bottom = (view?.bottom ?? window.innerHeight) + LAZY_MARGIN
    // 재는 것을 먼저 끝낸다 — 그리면서 재면 줄마다 레이아웃을 다시 계산한다
    const near = added.filter((el) => {
      const rect = el.getBoundingClientRect()
      return rect.bottom >= top && rect.top <= bottom
    })
    for (const el of near) this.rows.get(el)?.show(true, entering)
  }

  dispose(): void {
    this.observer?.disconnect()
    this.observer = null
    // StrictMode는 효과를 풀었다가 다시 건다 — 남은 줄은 다시 재서 잇는다
    this.pending = [...this.rows.keys()] as HTMLElement[]
    this.started = false
  }

  private observe(first: HTMLElement): void {
    if (this.observer) return
    this.root = findScrollParent(first)
    this.observer = new IntersectionObserver((entries) => this.onIntersect(entries), {
      root: this.root,
      rootMargin: `${LAZY_MARGIN}px 0px`
    })
    for (const el of this.rows.keys()) this.observer.observe(el)
  }

  private onIntersect(entries: IntersectionObserverEntry[]): void {
    // 목록이 감춰지면(다른 탭) 모든 줄이 화면을 떠난 것으로 온다 — 돌아왔을 때 그대로 있게 둔다
    const laidOut = isLaidOut(this.root)
    for (const { target, isIntersecting, boundingClientRect } of entries) {
      const row = this.rows.get(target)
      if (!row) continue
      if (isIntersecting) {
        row.show(true, false)
        continue
      }
      if (!laidOut) continue
      // 글을 쓰던 줄과 붙잡아 둔 줄(펼친 카드, 끌고 있는 카드)은 멀어져도 지우지 않는다
      if (target.contains(document.activeElement) || target.hasAttribute(KEEP_ATTRIBUTE)) continue
      // 떠나는 줄의 실제 높이를 아직 그리지 않은 줄의 자리 크기로 쓴다
      if (target.childElementCount > 0) setRowHeight(this.list, boundingClientRect.height)
      row.show(false, false)
    }
  }
}
