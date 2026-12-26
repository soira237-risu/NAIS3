/**
 * NAI 엔드포인트.
 *
 * 2026-06 이전: user 계열이 api.novelai.net에서 image.novelai.net으로 이동했다.
 * 2026-08 V5 업스케일러 전환으로 /ai/upscale도 image 호스트를 사용한다.
 */
export const NAI_HOST = 'https://image.novelai.net'

export const ENDPOINTS = {
  generateImage: `${NAI_HOST}/ai/generate-image`,
  generateImageStream: `${NAI_HOST}/ai/generate-image-stream`,
  encodeVibe: `${NAI_HOST}/ai/encode-vibe`,
  augmentImage: `${NAI_HOST}/ai/augment-image`,
  subscription: `${NAI_HOST}/user/subscription`,
  upscale: `${NAI_HOST}/ai/upscale`
} as const

/** Headers of a JSON request to NAI. Electron-free, so the browser development gateway uses it too */
export function naiHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token.trim()}`,
    'Content-Type': 'application/json',
    // 500 에러 리포트용 상관관계 ID (docs/nai-api-2026-07.md)
    'x-correlation-id': Math.random().toString(36).slice(2, 8)
  }
}
