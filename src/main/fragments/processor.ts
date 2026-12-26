/**
 * 조각 프롬프트/와일드카드 처리기 — NAIS2 fragment-processor.ts 이식.
 *
 * 지원 문법 (NAIS2와 동일):
 * 1. <이름> / <폴더/이름> — 조각에서 랜덤 줄 선택 (선택된 줄은 재귀 치환)
 * 2. <*이름> — 순차 선택 (배치 생성용, 경로별 카운터)
 * 3. <a|b|c> — 인라인 랜덤
 * 4. (a, b/c, d) — 괄호 와일드카드 (옵션에 쉼표 포함 가능)
 * 5. a/b/c — 쉼표 구분 태그 안의 단순 슬래시 (공백·URL 제외)
 *
 * NAIS2와 다른 점: 재귀 깊이 가드(10) 추가 — 자기 참조 조각의 무한 루프 방지.
 */

import { normalizeFragmentPath } from '../../shared/fragment-path'

export interface FragmentSource {
  /** path("폴더/이름" 또는 "이름")로 조각 줄 목록 조회. 없으면 null */
  getLines: (path: string) => string[] | null
}

/** content → 치환용 줄 목록. #로 시작하는 줄만 주석(NAIS2·프롬프트와 동일 규칙), 빈 줄 제외 */
export function contentToLines(content: string): string[] {
  return content
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'))
}

/** 조각 목록 → 치환기 조회 소스. "이름"과 폴더 안의 조각은 "폴더/이름"으로도 찾는다 */
export function fragmentSourceFrom(
  folders: readonly { id: number; name: string }[],
  fragments: readonly { name: string; content: string; folderId: number | null }[]
): FragmentSource {
  const folderName = new Map(folders.map((f) => [f.id, f.name]))
  const byPath = new Map<string, string[]>()
  for (const f of fragments) {
    const lines = contentToLines(f.content)
    // 참조 측(normalizePath)과 동일하게 trim — 이름/폴더에 공백이 섞여도 <이름>과 매칭되게
    byPath.set(normalizeFragmentPath(f.name), lines)
    const folder = f.folderId != null ? folderName.get(f.folderId) : null
    if (folder) byPath.set(normalizeFragmentPath(`${folder}/${f.name}`), lines)
  }
  return { getLines: (path) => byPath.get(path) ?? null }
}

const MAX_DEPTH = 10
const sequentialCounters = new Map<string, number>()

export function resetSequentialCounters(): void {
  sequentialCounters.clear()
}

function processFileWildcards(
  prompt: string,
  source: FragmentSource,
  rng: () => number,
  depth: number,
  peek: boolean
): string {
  if (depth > MAX_DEPTH) return prompt
  const filePattern = /<([^<>]+)>/g

  return prompt.replace(filePattern, (match, content: string) => {
    const trimmed = content.trim()

    // 인라인 와일드카드: <a|b|c>
    if (trimmed.includes('|')) {
      const options = splitOptions(trimmed, '|')
      if (options.length === 0) return match
      return options[Math.floor(rng() * options.length)]
    }

    // 순차 모드: <*이름>
    const isSequential = trimmed.startsWith('*')
    const path = normalizeFragmentPath(isSequential ? trimmed.slice(1) : trimmed)
    if (!path) return match

    const lines = source.getLines(path)
    if (!lines || lines.length === 0) return match // 조각 없으면 원본 유지 (NAIS2 동일)

    let line: string
    if (isSequential) {
      const index = sequentialCounters.get(path) ?? 0
      line = lines[index % lines.length]
      // peek(토큰 카운트 등 미리보기)일 땐 순차 카운터를 소모하지 않는다
      if (!peek) sequentialCounters.set(path, index + 1)
    } else {
      line = lines[Math.floor(rng() * lines.length)]
    }

    // 선택된 줄 안의 중첩 조각 재귀 치환
    return processFileWildcards(line, source, rng, depth + 1, peek)
  })
}

/** 와일드카드 옵션 — 구분자로 나눠 trim, 빈 항목은 버린다 */
function splitOptions(text: string, separator: string): string[] {
  return text
    .split(separator)
    .map((o) => o.trim())
    .filter((o) => o.length > 0)
}

/** (a, b/c, d) — 괄호 안에 슬래시가 있으면 옵션 세트 중 하나 선택 */
function processParenthesisWildcards(prompt: string, rng: () => number): string {
  const parenPattern = /\(([^()]+\/[^()]+)\)/g
  return prompt.replace(parenPattern, (_match, content: string) => {
    const options = splitOptions(content, '/')
    if (options.length <= 1) return content
    return options[Math.floor(rng() * options.length)]
  })
}

/** 쉼표 구분 태그 안의 a/b/c (공백 없음, URL 아님). 줄 단위로 처리해 개행을 보존한다 */
function processSimpleWildcards(prompt: string, rng: () => number): string {
  // ⚠️ 전체를 split(',')→join(', ')하면 trim이 개행을 삼켜 프롬프트가 한 줄로 붕괴한다
  //    (주석(#) 범위가 전체로 번져 빈 프롬프트가 전송되던 버그의 원인)
  return prompt
    .split('\n')
    .map((line) =>
      line
        .split(',')
        .map((tag) => {
          const trimmed = tag.trim()
          if (
            trimmed.includes('/') &&
            !trimmed.startsWith('http') &&
            !trimmed.includes('://') &&
            !trimmed.includes(' ')
          ) {
            const options = splitOptions(trimmed, '/')
            if (options.length > 1) return options[Math.floor(rng() * options.length)]
          }
          return trimmed
        })
        .join(', ')
    )
    .join('\n')
}

export function processWildcards(
  prompt: string,
  source: FragmentSource,
  rng: () => number = Math.random,
  /** true면 순차 카운터를 소모하지 않는 미리보기 치환 (토큰 카운트용) */
  peek = false
): string {
  if (!prompt) return prompt
  let result = processFileWildcards(prompt, source, rng, 0, peek)
  result = processParenthesisWildcards(result, rng)
  result = processSimpleWildcards(result, rng)
  return result
}
