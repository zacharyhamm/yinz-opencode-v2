// Random use, checked against OpenCode's server after every step. Each seed is a repeatable
// sequence of actions, apart from timing. Try more with E2E_SEEDS, such as `E2E_SEEDS=100-140`.
import { call, fail, gate, hold, question, say, shell, subagent } from "./lib/model.mjs"
import { startProxy } from "./lib/proxy.mjs"
import { assert, sleep, suite, until } from "./lib/scenario.mjs"

const STEPS = Number(process.env.E2E_STEPS ?? 18)
const [first, final = first] = (process.env.E2E_SEEDS ?? "1-8").split("-").map(Number)
const seeds = Array.from({ length: final - first + 1 }, (_, i) => first + i)

function random(seed) {
  const next = () => {
    seed = (seed + 0x6D2B79F5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { chance: (p) => next() < p, pick: (list) => list[Math.floor(next() * list.length)], upTo: (n) => 1 + Math.floor(next() * n) }
}

suite("random use", { mcp: true, concurrency: 6 }, (scenario) => {
  for (const seed of seeds) {
    scenario(`seed ${seed}`, async (box) => {
      const { model, api } = box
      const { chance, pick, upTo } = random(seed)
      const proxy = await startProxy(box.port)
      box.cleanup(() => proxy.close())
      const pane = await box.spawn({ args: ["--server", proxy.url], env: { OPENCODE_PASSWORD: box.password } })
      pane.restarted = true
      const gates = new Set()
      const trace = []
      let serial = 0
      let offline = false

      function script(depth = 0) {
        const steps = []
        for (let i = upTo(3); i > 0; i--) {
          steps.push(pick([
            () => shell(`echo ${seed}-${++serial}`),
            () => (reply) => { for (let n = upTo(3); n > 0; n--) shell(`echo ${seed}-${++serial}`)(reply) },
            () => call("glob", { pattern: "*" }),
            () => question("Which color?"),
            () => call("execute", { code: "return await tools.helper.ask({})" }),
            () => { const g = gate(); gates.add(g); return hold(g, shell(`echo ${seed}-${++serial}`)) },
            () => depth < 2 ? subagent(script(depth + 1)) : say("deep enough"),
            () => fail(400),
          ])())
        }
        return model.on(`<${seed}.${++serial}>`, ...steps, say(`finished ${seed}`))
      }

      const actions = {
        async prompt({ state }) {
          if (state !== "Idle" || offline) return false
          // Yinz can only prompt a conversation, so the home screen needs a person.
          if (!(await pane.status()).session) return pane.enter(script())
          const { outcome, message } = await pane.prompt(script(), { wait: false })
          // Any seed's reload ends every agent in Yinz for a moment. A prompt can fall into that gap.
          if (Date.now() - box.box.reloadedAt < 3_000) return
          assert.equal(outcome, "submitted", `${message}\n${await pane.describe()}`)
        },
        async type({ state }) {
          if (state === "Waiting" || offline) return false
          await pane.enter(script())
        },
        async answer({ permissions = [], forms = [], shared = [] }) {
          const request = pick([...permissions, ...forms, ...shared])
          if (!request) return false
          await box.answer(request, pane.cwd, pick(["once", "once", "reject"]))
        },
        async approve({ permissions = [] }) {
          if (!permissions.length || offline) return false
          await pane.keys("Enter")
        },
        async release() {
          const g = pick([...gates])
          if (!g) return false
          gates.delete(g)
          g.open()
        },
        async interrupt({ active = [] }) {
          if (!active.length || chance(0.5)) return false
          await api("POST", `/session/${pick(active)}/interrupt`)
        },
        async reload() {
          if (chance(0.5)) return false
          box.box.reloadHook()
          await sleep(300)
        },
        async disconnect() {
          if (offline) return false
          proxy.cut()
          offline = true
        },
        async forget({ family = [] }) {
          if (family.length < 2 || chance(0.6)) return false
          await api("DELETE", `/session/${family.at(-1)}`)
        },
        async leave({ state }) {
          if (state === "Waiting" || offline || chance(0.6)) return false
          await pane.enter("/new")
        },
      }

      let session
      async function settle() {
        await sleep(pick([0, 50, 300]))
        if (offline) return
        const truth = await pane.agrees(undefined, { timeout: 10_000, stable: 400 })
        session = truth.session
      }

      try {
        for (let step = 0; step < STEPS; step++) {
          const truth = await pane.truth(session).catch(() => ({ state: "Idle" }))
          let name
          do {
            name = pick(["prompt", "prompt", "prompt", "type", "answer", "answer", "approve", "approve", "release", "release",
              "interrupt", "reload", "disconnect", "forget", "leave"])
          } while (await actions[name](truth) === false)
          trace.push(name)
          if (offline && name !== "disconnect" && chance(0.5)) {
            proxy.restore()
            offline = false
            trace.push("reconnect")
          }
          await settle()
        }
        // In the end everything can be answered, and the pane still works.
        proxy.restore()
        if (offline) trace.push("reconnect")
        offline = false
        trace.push("finish")
        await until(async () => {
          for (const g of gates) g.open()
          const truth = await pane.agrees(undefined, { timeout: 12_000, stable: 300 })
          await actions.answer(truth)
          return truth.state === "Idle" && !truth.active?.length
        }, "all work to end", { timeout: 30_000, explain: pane.describe })
        if (!(await pane.status()).session) await pane.enter("hello")
        await pane.agrees()
        // Other seeds keep reloading the hook, which makes Yinz give up on a prompt.
        await until(async () => (await pane.prompt("one last thing", { timeout: "4s" })).outcome === "completed", "a last answer", {
          timeout: 20_000, every: 500, explain: pane.describe,
        })
      } catch (error) {
        error.message = `seed ${seed}: ${trace.join(" > ")}\n${error.message}`
        throw error
      }
    }, { timeout: 110_000 })
  }
})
