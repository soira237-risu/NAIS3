import { app } from 'electron'
import { join } from 'path'
import { countWithT5Tokenizer, loadT5Tokenizer, type T5Vocab } from './t5-tokenizer-core'

let vocab: T5Vocab | null = null

/** T5 토큰 수 (V4/4.5 프롬프트, 한도 512) — 구현은 t5-tokenizer-core */
export function countTokens(text: string): number {
  vocab ??= loadT5Tokenizer(join(app.getAppPath(), 'resources', 't5_tokenizer.json'))
  return countWithT5Tokenizer(vocab, text)
}
