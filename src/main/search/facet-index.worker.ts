import { parentPort, workerData } from 'worker_threads'
import { buildFacetIndex } from './schema'

/** 필터 팝오버의 작가 인덱스를 메인 스레드 밖에서 만든다 (indexer.ts의 startFacetIndexBuild) */
export interface FacetIndexWorkerData {
  path: string
}

export type FacetIndexWorkerMessage =
  { type: 'done'; created: boolean; ms: number } | { type: 'error'; message: string }

const port = parentPort
if (!port) throw new Error('Facet index worker requires a parent port')

const { path } = workerData as FacetIndexWorkerData
const started = performance.now()
try {
  const created = buildFacetIndex(path)
  port.postMessage({
    type: 'done',
    created,
    ms: performance.now() - started
  } satisfies FacetIndexWorkerMessage)
} catch (error) {
  port.postMessage({
    type: 'error',
    message: error instanceof Error ? error.message : String(error)
  } satisfies FacetIndexWorkerMessage)
}
