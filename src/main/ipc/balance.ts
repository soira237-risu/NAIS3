import { logBalance } from '../nai/anlas-log'
import type { NaiAccountBalance } from '../nai/account-router'
import { fetchAnlasBalance } from '../nai/client'
import { broadcast } from './broadcast'

/** Logs a balance that was looked up and sends it to every window. A failed lookup is dropped */
export function publishBalance({ anlas, tier, usage }: NaiAccountBalance, accountId: string): void {
  if (anlas === null) return
  logBalance(anlas, accountId)
  broadcast('anlas:balance', { anlas, tier, ...(usage ? { usage } : {}) })
}

/** Looks the balance up again after a paid request, in the background — a failure changes nothing */
export function refreshBalance(token: string, accountId: string): void {
  void fetchAnlasBalance(token).then((balance) => publishBalance(balance, accountId))
}
