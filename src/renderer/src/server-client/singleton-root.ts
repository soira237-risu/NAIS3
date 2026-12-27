import type { ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

/** A React root in its own element at the end of <body>, made on the first render */
export function singletonRoot(id: string): { render(element: ReactElement): void; remove(): void } {
  let root: Root | null = null
  return {
    render(element) {
      if (!root) {
        const host = document.createElement('div')
        host.id = id
        document.body.appendChild(host)
        root = createRoot(host)
      }
      root.render(element)
    },
    remove() {
      root?.unmount()
      root = null
      document.getElementById(id)?.remove()
    }
  }
}
