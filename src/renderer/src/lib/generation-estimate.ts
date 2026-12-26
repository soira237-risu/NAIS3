import { useMemo } from 'react'
import {
  effectiveGenerationStrength,
  estimateAnlas,
  isOpusUsageDepleted,
  type AnlasEstimate,
  type AnlasEstimateInput
} from '@shared/anlas'
import { inpaintingModelFor, modelCapabilities } from '@shared/nai-models'
import { snapNaiResolution } from '@shared/nai-resolution'
import { sentReferenceCount } from '@shared/precise-reference'
import { useGenerationStore } from '../stores/generation-store'
import { useCharRefsStore, useVibesStore } from '../stores/refs-store'

/**
 * 지금 설정으로 생성하면 드는 Anlas 추정 (프롬프트 패널의 생성 버튼 설명과 폰 폭 사용량 칩이 함께 쓴다).
 * 게이지 소진 판정도 메인의 isOpusUsageDepleted와 같게 — 미리 알림이 실제 차감과 맞도록
 */
export function useGenerationEstimate(): { input: AnlasEstimateInput; estimate: AnlasEstimate } {
  const model = useGenerationStore((s) => s.request.model)
  const width = useGenerationStore((s) => s.request.width)
  const height = useGenerationStore((s) => s.request.height)
  const steps = useGenerationStore((s) => s.request.steps)
  const i2iStrength = useGenerationStore((s) => s.request.i2iStrength)
  const source = useGenerationStore((s) => s.source)
  const batchCount = useGenerationStore((s) => s.batchCount)
  const tier = useGenerationStore((s) => s.subscriptionTier)
  const opusUsage = useGenerationStore((s) => s.opusUsage)
  const enabledVibes = useVibesStore((s) => s.items.filter((v) => v.enabled).length)
  const unencodedVibes = useVibesStore(
    (s) => s.items.filter((v) => v.enabled && !v.encodedModels?.includes(model)).length
  )
  const estimateModel = source?.maskBase64 ? inpaintingModelFor(model) : model
  // 실제로 보낼 레퍼런스만 (Outfit 미지원 모델의 Outfit, V5 인페인트는 제외)
  const sentCrefs = useCharRefsStore((s) =>
    sentReferenceCount(
      s.items.filter((c) => c.enabled).map((c) => c.refType),
      estimateModel,
      Boolean(source?.maskBase64)
    )
  )
  const vibes = modelCapabilities(model).vibes

  return useMemo(() => {
    const size = source ? snapNaiResolution(source.width, source.height) : { width, height }
    const input: AnlasEstimateInput = {
      model: estimateModel,
      width: size.width,
      height: size.height,
      steps,
      strength: effectiveGenerationStrength(
        Boolean(source),
        Boolean(source?.maskBase64),
        i2iStrength
      ),
      charRefCount: sentCrefs,
      isOpus: tier === 'opus',
      opusUsageExhausted: opusUsage ? isOpusUsageDepleted(opusUsage) : undefined,
      batchCount,
      vibeCount: vibes ? enabledVibes : 0,
      unencodedVibes: vibes ? unencodedVibes : 0
    }
    return { input, estimate: estimateAnlas(input) }
  }, [
    estimateModel,
    width,
    height,
    steps,
    i2iStrength,
    source,
    sentCrefs,
    tier,
    opusUsage,
    batchCount,
    vibes,
    enabledVibes,
    unencodedVibes
  ])
}
