// A TCP proxy that can cut the terminal UI off from its server, as a network or a restart would.
import { connect, createServer } from "node:net"

export async function startProxy(target) {
  const open = new Set()
  let down = false
  const server = createServer((near) => {
    if (down) return near.destroy()
    const far = connect(target, "127.0.0.1")
    const pair = { near, far }
    open.add(pair)
    const close = () => { near.destroy(); far.destroy(); open.delete(pair) }
    for (const socket of [near, far]) socket.on("error", close).on("close", close)
    near.pipe(far)
    far.pipe(near)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const cut = () => {
    down = true
    for (const { near, far } of open) { near.destroy(); far.destroy() }
  }
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    cut,
    restore() { down = false },
    close() { cut(); server.close() },
  }
}
