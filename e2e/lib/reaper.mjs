// Cleans up a sandbox when the test process is done with it or dies, even by SIGKILL. It runs on
// its own and notices the end of the test process because its standard input closes.
import { readdirSync, readFileSync, rmSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"

const [dir, keep] = process.argv.slice(2)
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {})
for await (const _ of process.stdin);

/** Stop every process that has this sandbox as its home, and nothing else. */
function sweep() {
  let found = 0
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
    try {
      if (!readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`HOME=${dir}/home`)) continue
      process.kill(Number(pid), "SIGKILL")
      found++
    } catch {}
  }
  return found
}
// A process can start another one while we look, so stop only after finding none for a while.
for (let quiet = 0, tries = 0; quiet < 3 && tries < 50; tries++) {
  quiet = sweep() ? 0 : quiet + 1
  await sleep(50)
}
if (keep) console.error(`Kept ${dir}`)
else rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
