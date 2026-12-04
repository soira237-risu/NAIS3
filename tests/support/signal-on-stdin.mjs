import { createInterface } from 'node:readline'
import { isMainThread } from 'node:worker_threads'

// Preloaded into the server by tests (`--import`) to deliver SIGTERM/SIGINT through stdin: a line
// "SIGTERM" makes the process emit the signal to its own listeners, which is what Node does when
// the OS delivers it. Windows cannot send these signals to another process (child.kill() there
// terminates it outright), so this is how the tests reach the server's real shutdown handler.

if (isMainThread && process.stdin && !process.stdin.isTTY) {
  const lines = createInterface({ input: process.stdin })
  lines.on('line', (line) => {
    const signal = line.trim()
    if (signal === 'SIGTERM' || signal === 'SIGINT') process.emit(signal, signal)
  })
  // stdin must not keep a server alive that is otherwise done
  process.stdin.unref?.()
}
