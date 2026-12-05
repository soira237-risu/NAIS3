import { BatteryCharging, Coins, Ticket } from 'lucide-react'
import { useMemo } from 'react'
import {
  displayOpusUsagePercent,
  effectiveGenerationStrength,
  estimateAnlas,
  formatAnlasEstimate,
  formatOpusUsageRefill,
  isOpusUsageDepleted,
  opusUsagePurchasedPercent,
  type AnlasEstimate,
  type AnlasEstimateInput
} from '@shared/anlas'
import { formatAnlasPaidReasons, generationCharge } from '@shared/anlas-guard'
import { inpaintingModelFor, modelCapabilities } from '@shared/nai-models'
import { snapNaiResolution } from '@shared/nai-resolution'
import { sentReferenceCount } from '@shared/precise-reference'
import { useT } from '../lib/i18n'
import { cn } from '../lib/utils'
import { useGenerationStore } from '../stores/generation-store'
import { useCharRefsStore, useVibesStore } from '../stores/refs-store'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'

/** NAI 웹 `MaxPurchasedPercent` — 추가 사용량 칸의 최대치 (타이틀 바와 같다) */
const MAX_PURCHASED_PERCENT = 400

/**
 * 지금 설정으로 생성하면 드는 Anlas 추정. 프롬프트 패널의 생성 버튼 설명과 같은 입력을 쓴다
 * (게이지 소진 판정도 메인의 isOpusUsageDepleted와 같게 — 미리 알림이 실제 차감과 맞도록)
 */
function useGenerationEstimate(): { input: AnlasEstimateInput; estimate: AnlasEstimate } {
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

/**
 * 폰 폭 상단 바 오른쪽 — V5 게이지(Opus), Anlas 잔액, 이번 생성의 예상 소모(-N)를 칩으로 보이고,
 * 누르면 충전 속도·추가 사용량·소모 내역·유료 이유를 펼친다. 넓은 화면은 타이틀 바가 같은 값을
 * 마우스를 올렸을 때의 설명으로 보이지만, 터치에는 올리기가 없어 누르면 열리는 팝오버로 바꿨다.
 * 토큰이 없어 잔액을 모르면 아무것도 그리지 않는다.
 */
export function MobileUsageButton(): React.JSX.Element | null {
  const t = useT()
  const balance = useGenerationStore((s) => s.anlasBalance)
  const tier = useGenerationStore((s) => s.subscriptionTier)
  const usage = useGenerationStore((s) => s.opusUsage)
  const { input, estimate } = useGenerationEstimate()
  const batchCount = input.batchCount

  if (balance === null) return null
  // 게이지는 Opus만 있다. 지금 모델이 V5가 아니어도 남은 양은 보이게 둔다(V5로 바꾸기 전에 확인)
  const gauge = tier === 'opus' && usage ? usage : null
  const percent = gauge ? displayOpusUsagePercent(gauge) : 0
  const purchased = gauge ? opusUsagePurchasedPercent(gauge) : 0
  const depleted = gauge ? isOpusUsageDepleted(gauge) : false
  const cost = estimate.total
  const paidReasons = cost > 0 ? generationCharge(input, tier !== null).reasons : []

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-mobile-usage
          className="-mr-1 flex min-w-0 shrink-0 items-center gap-1 rounded-lg p-1 font-mono text-[11.5px] text-muted transition-colors hover:bg-surface-2 data-[state=open]:bg-surface-2"
        >
          <span className="sr-only">{t('ui.mobileUsageDetails')}</span>
          {gauge && (
            <span
              className={cn(
                'flex items-center gap-1 rounded-md bg-surface-2 px-1.5 py-0.5',
                depleted && 'text-danger-ink'
              )}
            >
              <BatteryCharging
                size={12}
                aria-hidden
                className={depleted ? 'text-danger-ink' : 'text-accent-ink'}
              />
              <span className="sr-only">{t('ui.v5Usage')}</span>
              {percent}%
              {purchased > 0 && (
                <>
                  <Ticket size={11} aria-hidden className="ml-0.5 text-hue-violet" />+{purchased}%
                </>
              )}
            </span>
          )}
          <span className="flex items-center gap-1 rounded-md bg-surface-2 px-1.5 py-0.5">
            <Coins size={12} aria-hidden className="text-anlas" />
            <span className="sr-only">Anlas</span>
            {balance.toLocaleString()}
          </span>
          {cost > 0 && (
            <span className="rounded-md bg-danger px-1.5 py-0.5 font-medium text-on-danger">
              <span className="sr-only">{t('ui.mobileAnlasThisGeneration')}</span>-{cost}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label={t('ui.mobileUsageDetails')}
        className="flex w-72 flex-col gap-3 p-3 text-[12.5px]"
      >
        {gauge && (
          <section className="flex flex-col gap-1.5">
            <div className="flex items-center gap-1.5">
              <BatteryCharging
                size={14}
                aria-hidden
                className={depleted ? 'text-danger-ink' : 'text-accent-ink'}
              />
              <span className="flex-1 font-medium text-ink">{t('ui.v5Usage')}</span>
              <span className={cn('font-mono', depleted ? 'text-danger-ink' : 'text-ink')}>
                {percent}%
              </span>
            </div>
            <Meter fill={percent / 100} barClassName={depleted ? 'bg-danger' : 'bg-accent'} />
            <p className="text-[11.5px] leading-snug text-muted">
              {gauge.isNegative
                ? `${t('ui.v5RechargeGaugeDepletedAnlasIsUsedUntilItRecharges')} · ${formatOpusUsageRefill(gauge, t)}`
                : formatOpusUsageRefill(gauge, t)}
            </p>
            {purchased > 0 && (
              <div className="flex items-center gap-1.5">
                <Ticket size={13} aria-hidden className="text-hue-violet" />
                <span className="flex-1 text-muted">{t('ui.v5ExtraUsageValue', purchased)}</span>
                <span className="flex gap-0.5" aria-hidden>
                  {Array.from({ length: MAX_PURCHASED_PERCENT / 100 }, (_, index) => (
                    <Meter
                      key={index}
                      fill={(purchased - index * 100) / 100}
                      className="w-4"
                      barClassName="bg-hue-violet"
                    />
                  ))}
                </span>
              </div>
            )}
          </section>
        )}
        <section className={cn('flex flex-col gap-1.5', gauge && 'border-t border-line pt-3')}>
          <div className="flex items-center gap-1.5">
            <Coins size={14} aria-hidden className="text-anlas" />
            <span className="flex-1 font-medium text-ink">Anlas</span>
            <span className="font-mono text-ink">{balance.toLocaleString()}</span>
          </div>
          <p className="text-[11.5px] leading-snug text-faint">
            {t('ui.anlasBalanceUpdatesAfterEachGeneration')}
          </p>
          <div className="mt-1 flex items-center gap-1.5">
            <span className="flex-1 font-medium text-ink">{t('ui.mobileAnlasThisGeneration')}</span>
            <span className={cn('font-mono', cost > 0 ? 'text-danger-ink' : 'text-ink')}>
              {cost > 0 ? `-${cost}` : '0'}
            </span>
          </div>
          {/* V5는 생성이 게이지에서 빠져도 레퍼런스·바이브 비용은 Anlas로 따로 든다 —
              formatAnlasEstimate는 게이지 문구 하나만 돌려주므로 Anlas 내역을 따로 붙인다 */}
          {estimate.usesOpusUsage && (
            <p className="text-[11.5px] leading-snug text-muted">
              {formatAnlasEstimate(estimate, batchCount, t)}
            </p>
          )}
          {(!estimate.usesOpusUsage || cost > 0) && (
            <p className="text-[11.5px] leading-snug text-muted">
              {formatAnlasEstimate({ ...estimate, usesOpusUsage: false }, batchCount, t)}
            </p>
          )}
          {paidReasons.length > 0 && (
            <p className="text-[11.5px] leading-snug text-muted">
              {t('ui.mobileAnlasPaidBecauseValue', formatAnlasPaidReasons(paidReasons, t))}
            </p>
          )}
        </section>
      </PopoverContent>
    </Popover>
  )
}

function Meter({
  fill,
  className,
  barClassName
}: {
  fill: number
  className?: string
  barClassName: string
}): React.JSX.Element {
  // 빈 트랙은 faint 테두리로 칸 경계를 그린다 (타이틀 바 UsageMeter와 같은 이유 — 배경 대비가 낮다)
  return (
    <span
      aria-hidden
      className={cn(
        'block h-1.5 overflow-hidden rounded-full bg-paper inset-ring inset-ring-faint',
        className
      )}
    >
      <span
        className={cn(
          'block h-full rounded-full transition-[width] duration-300 motion-reduce:transition-none',
          barClassName
        )}
        style={{ width: `${Math.min(1, Math.max(0, fill)) * 100}%` }}
      />
    </span>
  )
}
