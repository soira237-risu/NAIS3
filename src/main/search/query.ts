import type Database from 'better-sqlite3'
import { normalizeSearchText } from '../../shared/search-extract'
import {
  artistNeedle,
  ftsPhrase,
  isAsciiTerm,
  kindGroupOf,
  textMatches,
  type CompiledSearch,
  type SearchTerm
} from '../../shared/search-query'
import type { SearchFacetCount, SearchFacets } from '../../shared/types'
import { hasFacetIndex } from './schema'

/**
 * 검색 필터 → SQL. 조건은 모두 *_search_meta(m)와 FTS5에만 건다 — payload_json을 LIKE로 훑지
 * 않는다. 텍스트 조건은 검색어마다 `m.id IN (SELECT rowid FROM fts WHERE fts MATCH ?)`로 하나씩
 * 붙여 AND·NOT을 그대로 표현한다. ASCII가 아닌 검색어(한글 캐릭터 이름 등)는 unicode61 토큰과
 * 맞지 않으므로 정규화 텍스트에 instr로 찾는다.
 */

export interface SearchScope {
  meta: 'image_search_meta' | 'library_search_meta'
  fts: 'image_search_fts' | 'library_search_fts'
  id: 'image_id' | 'library_image_id'
  /** 'any' 검색어가 보는 열 */
  anyColumns: readonly string[]
}

export const HISTORY_SCOPE: SearchScope = {
  meta: 'image_search_meta',
  fts: 'image_search_fts',
  id: 'image_id',
  anyColumns: ['prompt_text', 'artist_text', 'character_text']
}

export const LIBRARY_SCOPE: SearchScope = {
  meta: 'library_search_meta',
  fts: 'library_search_fts',
  id: 'library_image_id',
  anyColumns: ['name_text', 'prompt_text', 'artist_text', 'character_text']
}

export interface SqlWhere {
  sql: string
  params: unknown[]
  /**
   * 조건이 모두 FTS 검색어(부정 없음)일 때 그 교집합을 FTS5 식 하나로 쓴 것. FTS가 meta와 트리거로
   * 한 행씩 맞물려 있으면 `COUNT(*) … MATCH ftsMatch`가 meta를 행마다 찾아가는 COUNT와 같다
   * (countFilteredMatches가 문서 수로 확인하고, 어긋나면 meta로 센다)
   */
  ftsMatch?: string
}

function ftsCondition(scope: SearchScope): string {
  return `m.${scope.id} IN (SELECT rowid FROM ${scope.fts} WHERE ${scope.fts} MATCH ?)`
}

const placeholders = (n: number): string => Array.from({ length: n }, () => '?').join(',')

function termColumns(scope: SearchScope, term: SearchTerm): readonly string[] {
  if (term.field === 'artist') return ['artist_text']
  if (term.field === 'character') return ['character_text']
  return scope.anyColumns
}

/** 스택 이름이 검색어에 맞는 스택 id들 (라이브러리 'any' 검색어용). 스택은 많지 않아 JS로 맞춘다 */
function matchingStackIds(db: Database.Database, text: string): number[] {
  const stacks = db.prepare('SELECT id, name FROM library_stacks').all() as {
    id: number
    name: string
  }[]
  return stacks.filter((s) => textMatches([normalizeSearchText(s.name)], text)).map((s) => s.id)
}

function textCondition(
  db: Database.Database,
  scope: SearchScope,
  term: SearchTerm,
  params: unknown[]
): string | null {
  const columns = termColumns(scope, term)
  const parts: string[] = []
  if (isAsciiTerm(term.text)) {
    // 열 하나면 FTS5 열 필터, 'any'(전 열)면 필터 없이
    const phrase = ftsPhrase(term.text, columns.length === 1 ? columns[0] : undefined)
    if (phrase) {
      parts.push(ftsCondition(scope))
      params.push(phrase)
    }
  } else {
    for (const column of columns) {
      parts.push(`instr(m.${column}, ?) > 0`)
      params.push(column === 'artist_text' ? artistNeedle(term.text) : term.text)
    }
  }
  if (scope === LIBRARY_SCOPE && term.field === 'any') {
    const stackIds = matchingStackIds(db, term.text)
    if (stackIds.length > 0) {
      parts.push(
        `m.${scope.id} IN (SELECT id FROM library_images WHERE stack_id IN (${placeholders(stackIds.length)}))`
      )
      params.push(...stackIds)
    }
  }
  if (parts.length === 0) return null
  return parts.length === 1 ? parts[0] : `(${parts.join(' OR ')})`
}

/** 검색 조건 → `m`(meta) 별칭 기준 WHERE 절 (앞에 WHERE 없음, 조건이 없으면 '1') */
export function buildSearchWhere(
  db: Database.Database,
  scope: SearchScope,
  search: CompiledSearch
): SqlWhere {
  const conditions: string[] = []
  const params: unknown[] = []

  if (search.models.length > 0) {
    conditions.push(`m.model_id IN (${placeholders(search.models.length)})`)
    params.push(...search.models)
  }
  if (search.excludedModels.length > 0) {
    conditions.push(
      `(m.model_id IS NULL OR m.model_id NOT IN (${placeholders(search.excludedModels.length)}))`
    )
    params.push(...search.excludedModels)
  }
  if (search.kinds.length > 0) {
    conditions.push(`m.kind IN (${placeholders(search.kinds.length)})`)
    params.push(...search.kinds)
  }
  if (search.excludedKinds.length > 0) {
    conditions.push(
      `(m.kind IS NULL OR m.kind NOT IN (${placeholders(search.excludedKinds.length)}))`
    )
    params.push(...search.excludedKinds)
  }
  if (search.seed !== null) {
    conditions.push('m.seed = ?')
    params.push(search.seed)
  }
  if (search.dateFromUtc) {
    conditions.push('m.created_at >= ?')
    params.push(search.dateFromUtc)
  }
  if (search.dateToUtc) {
    conditions.push('m.created_at <= ?')
    params.push(search.dateToUtc)
  }
  if (search.favoritesOnly && scope === HISTORY_SCOPE) {
    conditions.push('m.image_id IN (SELECT id FROM images WHERE favorite = 1)')
  }
  if (search.seedOrText !== null) {
    const textParams: unknown[] = []
    const text = textCondition(
      db,
      scope,
      { field: 'any', text: String(search.seedOrText), negate: false },
      textParams
    )
    conditions.push(text ? `(m.seed = ? OR ${text})` : 'm.seed = ?')
    params.push(search.seedOrText, ...(text ? textParams : []))
  }
  for (const term of search.terms) {
    const termParams: unknown[] = []
    const condition = textCondition(db, scope, term, termParams)
    if (!condition) continue
    conditions.push(term.negate ? `NOT ${condition}` : condition)
    params.push(...termParams)
  }
  const sql = conditions.length > 0 ? conditions.join(' AND ') : '1'
  // FTS 조건은 인자를 검색어 하나씩만 받으므로, 조건이 모두 그것이면 params가 곧 검색어들이다
  const fts = ftsCondition(scope)
  if (conditions.length > 0 && conditions.every((condition) => condition === fts)) {
    return { sql, params, ftsMatch: params.map((phrase) => `(${String(phrase)})`).join(' AND ') }
  }
  return { sql, params }
}

// ── 검색 결과 수 ───────────────────────────────────────
// 필터를 건 히스토리는 무한 스크롤의 페이지마다 같은 COUNT를 다시 센다 — 20만 장에서 텍스트 검색어 하나에
// ~70 ms, 한글 검색어는 meta 전체를 훑어 ~160 ms. 이 연결에서 어떤 쓰기도 없었고(total_changes) 다른
// 연결의 커밋도 없었으면(data_version) 같은 SQL·인자의 결과는 같으므로 직전 값을 쓴다. 어느 테이블이든
// 쓰면 다시 센다 (즐겨찾기·스택 이름처럼 meta 밖의 조건도 있어서). 트랜잭션 안에서는 담아 두지 않는다
// (롤백돼도 total_changes는 줄지 않는다).

const COUNT_CACHE_SIZE = 8

interface CountCache {
  changes: number
  dataVersion: number
  counts: Map<string, number>
  /** FTS 표 이름 → 그 FTS의 문서 수가 meta 행 수와 같은가 (이 DB 상태에서 한 번 잰다) */
  ftsInSync: Map<string, boolean>
}

const countCaches = new WeakMap<Database.Database, CountCache>()

function paramKey(value: unknown): string {
  return `${typeof value}:${String(value)}`
}

/** 이 연결의 COUNT 캐시 — 그사이 이 연결의 쓰기나 다른 연결의 커밋이 있었으면 비운다 */
function currentCountCache(db: Database.Database): CountCache {
  const changes = db.prepare('SELECT total_changes()').pluck().get() as number
  const dataVersion = db.pragma('data_version', { simple: true }) as number
  let cache = countCaches.get(db)
  if (!cache || cache.changes !== changes || cache.dataVersion !== dataVersion) {
    cache = { changes, dataVersion, counts: new Map(), ftsInSync: new Map() }
    countCaches.set(db, cache)
  }
  return cache
}

function cachedCount(
  db: Database.Database,
  cache: CountCache,
  sql: string,
  params: unknown[]
): number {
  const key = [sql, ...params.map(paramKey)].join('\u0000')
  const cached = cache.counts.get(key)
  if (cached !== undefined) return cached
  const count = db
    .prepare(sql)
    .pluck()
    .get(...params) as number
  if (db.inTransaction) return count
  if (cache.counts.size >= COUNT_CACHE_SIZE) cache.counts.clear()
  cache.counts.set(key, count)
  return count
}

/**
 * FTS5 색인의 문서 수. `<fts>_data`의 id 1 행(averages 레코드)은 문서 수를 SQLite varint로 먼저 적고
 * 열마다 토큰 수를 잇는다 — FTS5가 문서를 넣고 뺄 때마다 같은 트랜잭션에서 고친다. 행이 없거나 읽을 수
 * 없으면 null (그때는 FTS로 세지 않는다). 20만 장에서도 한 행만 읽는다 (차가운 캐시 1~4 ms)
 */
function ftsDocumentCount(db: Database.Database, fts: string): number | null {
  const block = db.prepare(`SELECT block FROM ${fts}_data WHERE id = 1`).pluck().get()
  if (!Buffer.isBuffer(block) || block.length === 0) return null
  let value = 0
  for (let i = 0; i < 9; i++) {
    if (i >= block.length) return null
    const byte = block[i]
    if (i === 8) return value * 256 + byte
    value = value * 128 + (byte & 0x7f)
    if ((byte & 0x80) === 0) return value
  }
  return null
}

/**
 * FTS 문서 수가 meta 행 수와 같은가. FTS는 트리거로 meta와 한 행씩 맞물리지만, 손상·트리거 없이 쓴
 * 행 등으로 어긋나면 FTS에만 남은 문서가 FTS COUNT에 끼어 전체 수가 부푼다. 문서 수까지 같을 때만 FTS로
 * 센다. 이 DB 상태에서 한 번만 잰다 (meta COUNT는 가장 작은 인덱스를 훑는다: 20만 장 따뜻 ~0.05 ms,
 * 차가운 캐시 ~40 ms — 앱은 시작할 때 색인 상태를 세면서 그 인덱스를 이미 읽어 둔다)
 */
function ftsInSync(db: Database.Database, scope: SearchScope, cache: CountCache): boolean {
  const known = cache.ftsInSync.get(scope.fts)
  if (known !== undefined) return known
  const documents = ftsDocumentCount(db, scope.fts)
  const inSync =
    documents !== null &&
    documents === (db.prepare(`SELECT COUNT(*) FROM ${scope.meta}`).pluck().get() as number)
  cache.ftsInSync.set(scope.fts, inSync)
  return inSync
}

const metaCountSql = (scope: SearchScope, where: SqlWhere): string =>
  `SELECT COUNT(*) FROM ${scope.meta} m WHERE ${where.sql}`

/**
 * 필터에 맞는 행 수. 조건이 모두 FTS 검색어이고 FTS가 meta와 맞으면 FTS에서 바로 센다 — meta를 맞는
 * 행마다 찾아가지 않는다 (20만 장 첫 쪽 76 → 23 ms). 트랜잭션 안에서는 FTS의 문서 수가 아직 적히지
 * 않았을 수 있어 meta로 센다. fromFts면 목록이 덜 찼을 때 recountWithoutFts로 고친다
 */
export function countFilteredMatches(
  db: Database.Database,
  scope: SearchScope,
  where: SqlWhere
): { total: number; fromFts: boolean } {
  const cache = currentCountCache(db)
  if (where.ftsMatch !== undefined && !db.inTransaction && ftsInSync(db, scope, cache)) {
    const sql = `SELECT COUNT(*) FROM ${scope.fts} WHERE ${scope.fts} MATCH ?`
    return { total: cachedCount(db, cache, sql, [where.ftsMatch]), fromFts: true }
  }
  return { total: cachedCount(db, cache, metaCountSql(scope, where), where.params), fromFts: false }
}

/**
 * FTS로 센 수가 목록과 맞지 않았다 (쪽이 그 수보다 덜 찼다) — FTS에 meta 없는 문서가 있다는 뜻이다.
 * 이 DB 상태에서는 더 이상 FTS로 세지 않고 meta로 다시 센다
 */
export function recountWithoutFts(
  db: Database.Database,
  scope: SearchScope,
  where: SqlWhere
): number {
  const cache = currentCountCache(db)
  if (!db.inTransaction) cache.ftsInSync.set(scope.fts, false)
  return cachedCount(db, cache, metaCountSql(scope, where), where.params)
}

// ── 집계 (필터 팝오버) ─────────────────────────────────

const TOP_ARTISTS = 30

function facetsFor(db: Database.Database, scope: SearchScope): SearchFacets {
  const models = db
    .prepare(
      `SELECT model_id AS value, COUNT(*) AS count FROM ${scope.meta}
       WHERE model_id IS NOT NULL GROUP BY model_id ORDER BY count DESC`
    )
    .all() as SearchFacetCount[]

  const kindCounts = new Map<string, number>()
  const kindRows = db
    .prepare(
      `SELECT kind, COUNT(*) AS count FROM ${scope.meta} WHERE kind IS NOT NULL GROUP BY kind`
    )
    .all() as { kind: string; count: number }[]
  for (const row of kindRows) {
    const group = kindGroupOf(row.kind)
    if (group) kindCounts.set(group, (kindCounts.get(group) ?? 0) + row.count)
  }

  // 작가 수는 행마다 다르다 — artist_text를 나눠 센다. 같은 프롬프트로 여러 장을 뽑아 같은 조합이
  // 여러 행에 되풀이되므로, 조합마다 행 수를 먼저 세고 서로 다른 조합만 나눈다.
  const artistCounts = new Map<string, number>()
  for (const [text, rows] of artistCombinations(db, scope)) {
    for (const name of new Set(text.split(' '))) {
      if (name) artistCounts.set(name, (artistCounts.get(name) ?? 0) + rows)
    }
  }
  const topArtists = [...artistCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TOP_ARTISTS)
    .map(([value, count]) => ({ value, count }))

  return {
    models,
    kinds: [...kindCounts.entries()].map(([value, count]) => ({ value, count })),
    topArtists
  }
}

/**
 * artist_text 조합 → 행 수. 히스토리에 작가 인덱스(schema.ts, 기존 DB는 백필 뒤 워커가 만든다)가 있으면
 * 그것을 순서대로 읽어 SQL이 센다 — 정렬도 테이블 읽기도 없다. 없으면 GROUP BY가 임시 B-트리로 정렬해
 * 더 느리므로(20만 장 165 대 115 ms) 열만 읽어 JS로 센다. all()은 iterate()보다 행마다 드는 비용이 작다.
 */
function artistCombinations(db: Database.Database, scope: SearchScope): Iterable<[string, number]> {
  if (scope.meta === 'image_search_meta' && hasFacetIndex(db)) {
    const rows = db
      .prepare(
        `SELECT artist_text, COUNT(*) FROM image_search_meta
         WHERE artist_text != '' GROUP BY artist_text`
      )
      .raw()
      .all() as [string, number][]
    return rows
  }
  const rowsByText = new Map<string, number>()
  const artistTexts = db
    .prepare(`SELECT artist_text FROM ${scope.meta} WHERE artist_text != ''`)
    .pluck()
    .all() as string[]
  for (const text of artistTexts) rowsByText.set(text, (rowsByText.get(text) ?? 0) + 1)
  return rowsByText
}

// ── 집계 캐시 ──────────────────────────────────────────
// 팝오버를 열 때마다 meta 전체를 다시 세면 20만 장에서 메인 스레드가 0.2초 넘게 멈춘다. 집계는
// *_search_meta에만 기대므로 그 테이블이 바뀌지 않았으면 직전 결과를 그대로 돌려준다.
// - 이 연결의 쓰기: 연결 전용 TEMP 트리거가 meta의 INSERT·UPDATE·DELETE마다 범위별 카운터를 올린다
//   (새 이미지 색인, 삭제(images 삭제 트리거 포함), 백필, 색인 초기화, 백업 복원이 모두 여기를 지난다).
//   DB 파일의 스키마는 건드리지 않는다.
// - 다른 연결의 커밋: PRAGMA data_version이 바뀐다.
// - 연결을 새로 열면(복구·재시작) WeakMap 키가 달라 처음부터 다시 센다.
// 트랜잭션 안에서 센 값은 롤백되면 틀리므로 담아 두지 않는다. 트리거를 걸 수 없으면 캐시 없이 센다.

type FacetScope = 'history' | 'library'

interface FacetsCache {
  /** meta 테이블이 이 연결에서 바뀐 횟수 (범위별) */
  changes: Record<FacetScope, number>
  entries: Map<FacetScope, { changes: number; dataVersion: number; facets: SearchFacets }>
}

const META_CHANGED_FUNCTION = 'nais_search_meta_changed'

function facetTriggers(scope: FacetScope, table: string): string {
  return (['INSERT', 'UPDATE', 'DELETE'] as const)
    .map(
      (event) => `CREATE TEMP TRIGGER IF NOT EXISTS nais_facets_${scope}_${event.toLowerCase()}
        AFTER ${event} ON main.${table} BEGIN SELECT ${META_CHANGED_FUNCTION}('${scope}'); END;`
    )
    .join('\n')
}

const facetsCaches = new WeakMap<Database.Database, FacetsCache | null>()

function facetsCacheFor(db: Database.Database): FacetsCache | null {
  let cache = facetsCaches.get(db)
  if (cache !== undefined) return cache
  const state: FacetsCache = { changes: { history: 0, library: 0 }, entries: new Map() }
  try {
    db.function(META_CHANGED_FUNCTION, { deterministic: false }, (scope: unknown) => {
      if (scope === 'history' || scope === 'library') state.changes[scope]++
      return null
    })
    db.exec(
      facetTriggers('history', HISTORY_SCOPE.meta) + facetTriggers('library', LIBRARY_SCOPE.meta)
    )
    cache = state
  } catch {
    cache = null
  }
  facetsCaches.set(db, cache)
  return cache
}

export function searchFacets(db: Database.Database, scope: FacetScope): SearchFacets {
  const searchScope = scope === 'history' ? HISTORY_SCOPE : LIBRARY_SCOPE
  const cache = facetsCacheFor(db)
  if (!cache) return facetsFor(db, searchScope)
  const changes = cache.changes[scope]
  const dataVersion = db.pragma('data_version', { simple: true }) as number
  const cached = cache.entries.get(scope)
  if (cached && cached.changes === changes && cached.dataVersion === dataVersion) {
    return cached.facets
  }
  const facets = facetsFor(db, searchScope)
  if (!db.inTransaction) cache.entries.set(scope, { changes, dataVersion, facets })
  return facets
}
