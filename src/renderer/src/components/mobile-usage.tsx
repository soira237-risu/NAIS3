import { BatteryCharging, Coins, Ticket } from 'lucide-react'
import {
  displayOpusUsagePercent,
  formatAnlasEstimate,
  formatOpusUsageRefill,
  isOpusUsageDepleted,
  opusUsagePurchasedPercent
} from '@shared/anlas'
import { formatAnlasPaidReasons, generationCharge } from '@shared/anlas-guard'
import { useGenerationEstimate } from '../lib/generation-estimate'
import { useT } from '../lib/i18n'
import { cn } from '../lib/utils'
import { useGenerationStore } from '../stores/generation-store'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'
import { MAX_PURCHASED_PERCENT, UsageMeter } from './usage-meter'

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
            <UsageMeter
              fill={percent / 100}
              className="block"
              barClassName={depleted ? 'bg-danger' : 'bg-accent'}
            />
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
                    <UsageMeter
                      key={index}
                      fill={(purchased - index * 100) / 100}
                      className="block w-4"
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
