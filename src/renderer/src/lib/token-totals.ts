import { useEffect, useState } from 'react'

export interface TokenTotals {
  pos: number | null
  neg: number | null
}

/**
 * 포지티브·네거티브 글 묶음의 토큰 합 — 입력이 250ms 멈추면 tokens:count로 센다. 빈 묶음, 실패는 null.
 * 글마다 센 결과를 그대로 합산한다 (T5만 각 캡션에 EOS 포함).
 * posTexts·negTexts는 내용이 바뀔 때만 새 배열이어야 한다 (useMemo) — 배열이 바뀌면 다시 센다.
 */
export function useTokenTotals(
  model: string,
  posTexts: readonly string[],
  negTexts: readonly string[]
): TokenTotals {
  const [totals, setTotals] = useState<TokenTotals>({ pos: null, neg: null })
  useEffect(() => {
    const pos = posTexts.filter((t) => t.trim())
    const neg = negTexts.filter((t) => t.trim())
    if (pos.length === 0 && neg.length === 0) {
      const timer = setTimeout(() => setTotals({ pos: null, neg: null }))
      return () => clearTimeout(timer)
    }
    let cancelled = false
    const timer = setTimeout(() => {
      void window.nais
        .invoke('tokens:count', { texts: [...pos, ...neg], model })
        .then(({ counts }) => {
          if (cancelled) return
          const sum = (arr: number[]): number | null =>
            arr.length === 0 ? null : arr.reduce((a, b) => a + b, 0)
          setTotals({
            pos: sum(counts.slice(0, pos.length)),
            neg: sum(counts.slice(pos.length))
          })
        })
        .catch(() => {
          if (!cancelled) setTotals({ pos: null, neg: null })
        })
    }, 250)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [model, posTexts, negTexts])
  return totals
}
