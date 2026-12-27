import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties
} from 'react'
import { KEEP_ATTRIBUTE, LazyRowRegistry, ROW_HEIGHT_VAR, setRowHeight } from '../lib/lazy-rows'

const LazyRowContext = createContext<LazyRowRegistry | null>(null)

/** 줄이 많은 목록을 감싼다. 안의 LazyRow는 화면 가까이 있을 때만 내용을 그린다 (lib/lazy-rows) */
export function LazyRows({
  children,
  className,
  style,
  rowHeight,
  restoreScroll,
  boxRef
}: {
  children: React.ReactNode
  className?: string
  style?: CSSProperties
  /** 아직 그리지 않은 줄의 높이(px) 어림 — placeholder를 따로 주지 않는 줄에 쓴다 */
  rowHeight?: number
  /** 되돌릴 스크롤 위치. 맨 위에 있을 때만 쓴다 */
  restoreScroll?: () => number
  /** Also receives the list's element (e.g. to measure its grid columns) */
  boxRef?: (element: HTMLDivElement | null) => (() => void) | undefined
}): React.JSX.Element {
  const box = useRef<HTMLDivElement>(null)
  const setBox = useCallback(
    (element: HTMLDivElement | null) => {
      box.current = element
      const cleanup = boxRef?.(element)
      return () => {
        box.current = null
        cleanup?.()
      }
    },
    [boxRef]
  )
  const [registry] = useState(() => new LazyRowRegistry())
  useLayoutEffect(() => {
    if (rowHeight !== undefined) setRowHeight(box.current, rowHeight)
  }, [rowHeight])
  // 줄을 더하는 것은 늘 이 목록을 다시 그리는 쪽이다 — 그릴 때마다 새 줄을 잰다
  useLayoutEffect(() => registry.flush(box.current, restoreScroll))
  useEffect(() => () => registry.dispose(), [registry])
  return (
    <LazyRowContext.Provider value={registry}>
      <div ref={setBox} className={className} style={style}>
        {children}
      </div>
    </LazyRowContext.Provider>
  )
}

/**
 * 목록의 한 줄(칸). 멀리 있으면 같은 크기의 빈 상자만 둔다. 다시 가까워지면 내용을 새로 그리므로, 안의
 * 상태를 지켜야 하는 줄(펼친 카드, 끌고 있는 카드)은 keep으로 붙잡아 둔다
 */
export function LazyRow({
  children,
  keep = false,
  placeholder
}: {
  children: (entering: boolean) => React.ReactNode
  keep?: boolean
  /** 빈 상자의 크기 — 폭에 따라 높이가 정해지는 칸은 비율로 준다. 없으면 목록의 줄 높이 */
  placeholder?: CSSProperties
}): React.JSX.Element {
  const registry = useContext(LazyRowContext)
  const box = useRef<HTMLDivElement>(null)
  const [shown, setShown] = useState({ near: registry === null, entering: false })
  useLayoutEffect(() => {
    if (!registry || !box.current) return
    return registry.add(box.current, {
      show: (near, entering) => setShown((prev) => (prev.near === near ? prev : { near, entering }))
    })
  }, [registry])
  const real = shown.near || keep
  return (
    // 한 칸짜리 격자 — 안의 카드가 감싸기 전처럼 폭을 다 채운다
    <div
      ref={box}
      className="grid min-w-0 grid-cols-1"
      {...(keep ? { [KEEP_ATTRIBUTE]: '' } : undefined)}
      style={real ? undefined : (placeholder ?? { height: `var(${ROW_HEIGHT_VAR}, 42px)` })}
    >
      {real && children(shown.entering)}
    </div>
  )
}
