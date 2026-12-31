// A disposable Yinz session that runs the real plugin, the real hook and the real OpenCode. Only
// the model is fake. Everything has its own home, sockets and ports, so it can neither see nor
// disturb the Yinz session and the OpenCode server that you are using.

import { execFileSync, spawn } from "node:child_process"
import {
  appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { startModel } from "./model.mjs"

const REPO = fileURLToPath(new URL("../../", import.meta.url))
const SESSION = "e2e"
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function which(name) {
  const path = process.env.PATH.split(delimiter).map((dir) => join(dir, name)).find(existsSync)
  if (!path) throw new Error(`The end-to-end tests need ${name} on PATH`)
  return path
}

async function freePort() {
  const server = createServer()
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** Poll until `check` returns something truthy. `explain` describes what was there instead. */
export async function until(check, what, { timeout = 8_000, every = 60, explain } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) {
      const detail = explain ? `\n${await explain()}` : ""
      throw new Error(`Timed out after ${timeout} ms waiting for ${what}${detail}`)
    }
    await sleep(every)
  }
}

function run(command, args, { env, cwd, input, timeout = 60_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, timeout, stdio: ["pipe", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (data) => { stdout += data })
    child.stderr.on("data", (data) => { stderr += data })
    child.on("error", reject)
    child.on("close", (code) => resolve({ code, stdout, stderr }))
    child.stdin.on("error", () => {})
    child.stdin.end(input)
  })
}

export async function createSandbox(options) {
  const started = []
  try {
    return await startSandbox(options, started)
  } catch (error) {
    // What already runs would keep the test process alive, and the whole test run with it.
    for (const stop of started) stop()
    throw error
  }
}

async function startSandbox({ mcp = false, web = false, permissions, models, config = {} } = {}, started) {
  // Unix socket paths are limited to 108 bytes, so keep this short.
  const dir = mkdtempSync(join(tmpdir(), "yoe-"))
  const reaper = spawn(process.execPath, [fileURLToPath(new URL("reaper.mjs", import.meta.url)), dir, process.env.E2E_KEEP ?? ""], {
    detached: true, stdio: ["pipe", "ignore", "inherit"],
  })
  started.push(() => reaper.stdin.end())
  const path = (...parts) => join(dir, ...parts)
  const home = path("home")
  const yinz = which("yinz")
  const opencode = which("opencode")
  for (const name of ["home/.config/yinz", "home/.config/opencode", "run", "sock", "tmp", "bin", "reports", "plugin/target/release"]) {
    mkdirSync(path(name), { recursive: true, mode: 0o700 })
  }

  // Built from nothing: an inherited YINZ_* or XDG_* variable would point at the real session.
  const env = {
    PATH: [...new Set([dirname(yinz), dirname(opencode), dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"])].join(delimiter),
    HOME: home, SHELL: "/bin/sh", LANG: "C.UTF-8", TERM: "xterm-256color", COLORTERM: "truecolor",
    XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"),
    XDG_STATE_HOME: join(home, ".local/state"), XDG_CACHE_HOME: join(home, ".cache"), XDG_RUNTIME_DIR: path("run"),
    YINZ_SOCKET_DIR: path("sock"), TMPDIR: path("tmp"),
    // Nothing may leave this machine. Without a configured model that is ready in time, OpenCode
    // sends prompts to a free hosted one. The dead proxy stops anything these switches miss.
    OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_FREE_MODELS: "1",
    ...Object.fromEntries(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].flatMap((name) => [name, name.toLowerCase()])
      .map((name) => [name, "http://127.0.0.1:9"])),
    NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
    GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@localhost",
    GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@localhost",
  }

  if (web) {
    // The files of Yinz's web app are installed with its data, not inside the binary.
    const files = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "yinz/plugins/builtins/web")
    if (!existsSync(files)) throw new Error(`The web tests need Yinz's installed files in ${files}`)
    cpSync(files, join(home, ".local/share/yinz/plugins/builtins/web"), { recursive: true, dereference: true })
  }

  const model = await startModel()
  started.push(() => model.close())
  const port = await freePort()
  const password = "e2e-password"
  const webPort = web && await freePort()

  // The manifest without its build step: the binary is built once, before the tests.
  const binary = join(REPO, "target/release/yinz-opencode")
  if (!existsSync(binary) || !readFileSync(binary).includes(readFileSync(join(REPO, "provider.json")))) {
    throw new Error("The plugin is not built from this provider.json. Run `cargo build --release --locked --bin yinz-opencode --target-dir target`")
  }
  cpSync(binary, path("plugin/target/release/yinz-opencode"))
  cpSync(join(REPO, "provider.json"), path("plugin/provider.json"))
  writeFileSync(path("plugin/plugin.kdl"), readFileSync(join(REPO, "plugin.kdl"), "utf8").replace(/^build .*\n/m, ""))
  writeFileSync(join(home, ".config/yinz/config.kdl"), `show_startup_tips false
web { enabled ${web}; address "127.0.0.1"; port ${webPort || 1}; }
plugins {
    opencode location="file:${path("plugin/plugin.kdl")}" {
        shared true
    }
}
load_plugins {
    "opencode"
}
`)
  writeFileSync(join(home, ".config/opencode/service.json"), JSON.stringify({ port, password }))
  writeFileSync(join(home, ".config/opencode/opencode.jsonc"), JSON.stringify({
    model: "mock/m1", update: "disable",
    providers: { mock: {
      name: "Mock", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: model.url, apiKey: "x" },
      models: models ?? { m1: { name: "M1", capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 10_000_000, output: 4_000 } } },
    } },
    permissions: permissions ?? [{ action: "shell", resource: "*", effect: "ask" }],
    ...(mcp && { mcp: { servers: { helper: { type: "local", command: [process.execPath, fileURLToPath(new URL("mcp.mjs", import.meta.url))] } } } }),
    ...config,
  }, null, 2))

  const cli = (args, options = {}) => run(yinz, ["-s", SESSION, ...args], { env, cwd: dir, ...options })
  async function json(args, options) {
    const result = await cli(args, options)
    try {
      return JSON.parse(result.stdout)
    } catch {
      throw new Error(`yinz ${args.join(" ")} exited ${result.code}\n${result.stdout}\n${result.stderr}`)
    }
  }

  // Every report passes through this on its way to the real Yinz, one file for each pane.
  const recorder = path("bin/yinz-recorder")
  writeFileSync(recorder, `#!/bin/sh
[ "$1" = agent ] && exec '${yinz}' "$@"
json=$(cat)
drop='${path("reports")}'/"$YINZ_PANE_ID.drop"
if [ -f "$drop" ]; then
  case $json in *'"hook_event_name":"'"$(cat "$drop")"'"'*) rm "$drop"; exit 1;; esac
fi
busy='${path("reports")}'/"$YINZ_PANE_ID.busy.$$"
: > "$busy"
printf '%s' "$json" | '${yinz}' "$@"
code=$?
printf '{"code":%s,"at":%s,"hook":%s}\\n' "$code" "$(date +%s%3N)" "$json" >> '${path("reports")}'/"$YINZ_PANE_ID"
rm -f "$busy"
exit $code
`)
  chmodSync(recorder, 0o755)

  const hookFile = join(home, ".config/opencode/plugins/yinz/tui.js")
  async function installHook() {
    const result = await run(yinz, ["hooks", "install", "--agent", path("plugin/plugin.kdl")], { env, cwd: dir })
    if (result.code) throw new Error(`yinz hooks install failed: ${result.stderr}`)
    const installed = readFileSync(hookFile, "utf8")
    if (!installed.includes(JSON.stringify(yinz))) throw new Error("The installed hook does not name the yinz binary")
    writeFileSync(hookFile, installed.replace(JSON.stringify(yinz), JSON.stringify(recorder)))
  }
  await installHook()

  const server = run(opencode, ["service", "start"], { env, cwd: dir })
  await run(yinz, ["attach", "-b", SESSION], { env, cwd: dir })
  // Without a client, panes are only 50 columns wide.
  const client = spawn("script", ["-qfec", `stty cols 160 rows 48; exec '${yinz}' attach ${SESSION}`, "/dev/null"], {
    env, cwd: dir, stdio: ["pipe", "ignore", "ignore"],
  })
  client.on("error", () => {})
  started.push(() => client.kill())
  await until(async () => (await json(["action", "list-panes", "--json"])).some((pane) => pane.pane_columns > 150), "the client to attach")
  await until(async () => (await cli(["plugins", "log", "opencode"])).stdout.includes("Registered the OpenCode provider"), "the plugin to register")
  if ((await server).code) throw new Error(`Could not start the OpenCode server: ${(await server).stderr}`)

  async function api(method, route, body) {
    const response = await fetch(`http://127.0.0.1:${port}/api${route}`, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
        ...(body && { "content-type": "application/json" }),
      },
      body: body && JSON.stringify(body),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text.slice(0, 300)}`)
    const value = text ? JSON.parse(text) : undefined
    return value && "data" in value ? value.data : value
  }

  let projects = 0
  /** A new repository. Forms of MCP servers and `--continue` belong to a directory. */
  function project() {
    const cwd = path(`p${++projects}`)
    mkdirSync(cwd)
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd, env })
    // OpenCode identifies a project by its first commit, so that has to differ.
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", `start of ${cwd}`], { cwd, env })
    return cwd
  }

  const box = {
    dir, env, model, api, cli, json, project, installHook, hookFile, port, password, webPort,
    reloadedAt: 0,
    /** Make OpenCode reload the plugin, as installing a new version of the hook does. */
    reloadHook() {
      box.reloadedAt = Date.now()
      // Each terminal UI that loads the new file says so.
      const mark = `${path("reports")}/loaded-${box.reloadedAt}-`
      appendFileSync(hookFile, `\n;import("node:fs").then((fs) => fs.writeFileSync(${JSON.stringify(mark)} + process.env.YINZ_PANE_ID, ""))\n`)
      return { loadedBy: (pane) => existsSync(mark + pane.id.replace("terminal_", "")) }
    },
    /** Answer a permission request or dismiss a form, as another client would. */
    async answer(request, cwd, decision = "once") {
      if (!request.fields) return api("POST", `/session/${request.sessionID}/permission/${request.id}/reply`, { decision })
      const place = request.sessionID === "global" ? `?location[directory]=${encodeURIComponent(cwd)}` : ""
      return api("DELETE", `/session/${request.sessionID}/form/${request.id}${place}`)
    },
    opencode: (args) => run(opencode, args, { env, cwd: dir }),
    async spawn({ args = [], env: extra, cwd = project(), ready = true, flags = [] } = {}) {
      const file = { kind: "opencode", command: "opencode", args, ...(extra && { env: extra }) }
      const result = await json(
        ["agent", "spawn", "--file", "-", "--cwd", cwd, "--allow-outside-worktree", "--new-tab", "--json", ...flags],
        { input: JSON.stringify(file) },
      )
      if (!result.spawned) throw new Error(`Could not start OpenCode: ${JSON.stringify(result)}`)
      const pane = createPane(box, result.spawned.pane_id, cwd, path("reports"))
      if (ready) await pane.ready()
      return pane
    },
    async close() {
      await cli(["kill-session", SESSION], { timeout: 5_000 }).catch(() => {})
      client.kill()
      model.close()
      reaper.stdin.end()
      if (reaper.exitCode === null) await new Promise((resolve) => reaper.once("exit", resolve))
    },
  }
  return box
}

function createPane(box, id, cwd, reports) {
  const number = id.replace("terminal_", "")
  /** Yinz acts on a report before the recorder has written it down. What is seen next must include it. */
  async function recorded(result) {
    const value = await result
    const deadline = Date.now() + 2_000
    while (Date.now() < deadline && readdirSync(reports).some((name) => name.startsWith(`${number}.busy.`))) await sleep(10)
    return value
  }

  const pane = {
    id, cwd,
    async status() {
      const result = await recorded(box.json(["agent", "status", id, "--json"]))
      const entry = result.agents[0]
      return {
        outcome: result.outcome,
        state: entry?.agent.state,
        source: entry?.agent.source,
        waitingOn: entry?.agent.waiting_on,
        reason: entry?.agent.wait_reason,
        session: entry?.agent.session_id ?? undefined,
        ready: entry?.ready,
        notReady: entry?.not_ready_reason,
        entry,
      }
    },
    screen: async () => (await box.cli(["action", "dump-screen", "-p", id])).stdout,
    shows: (text, options) => until(async () => (await pane.screen()).includes(text), `the screen to show ${JSON.stringify(text)}`, {
      ...options, explain: pane.describe,
    }),
    type: (text) => box.cli(["action", "write-chars", "-p", id, "--", text]),
    keys: (...keys) => box.cli(["action", "send-keys", "-p", id, ...keys]),
    /** Type and submit, as a person would. */
    async enter(text) {
      await pane.type(text)
      await sleep(150)
      await pane.keys("Enter")
    },
    prompt: (text, { wait = true, timeout = "10s", flags = [] } = {}) =>
      recorded(box.json(["agent", "prompt", id, "--file", "-", "--json", "--timeout", timeout, ...(wait ? ["--wait"] : []), ...flags], { input: text })),
    wait: (submission, timeout = "10s") =>
      recorded(box.json(["agent", "wait", id, "--submission", submission, "--timeout", timeout, "--json"])),
    /** Wait until the agent is idle and its background work is done, as Yinz sees it. */
    idle: (timeout = "15s") => recorded(box.json(["agent", "wait", id, "--until", "idle", "--timeout", timeout, "--json"])),
    /** Go to the other conversation of a pane that has two. */
    async switchConversation() {
      await pane.enter("/sessions")
      // OpenCode marks the current conversation with a square, and the selection with a bar.
      const selected = async () => (await pane.screen()).split("\n").find((line) => line.includes("▪"))?.includes("┃")
      await until(async () => await selected() !== undefined, "the list of conversations", { explain: pane.describe })
      // OpenCode may still move the selection to the current one, but does not always do so.
      await sleep(300)
      await until(async () => {
        if (await selected() === false) return true
        await pane.keys("Down")
        await sleep(200)
      }, "the other conversation to be selected", { explain: pane.describe })
      await pane.keys("Enter")
    },

    // Terminal replies during startup count as input, which does not stop Yinz from prompting.
    ready: () => until(async () => {
      const status = await pane.status()
      return status.ready || status.notReady === "unconsumed_input"
    }, "the agent to be ready", { timeout: 12_000, explain: pane.describe }),
    /** After a reset, Yinz names the run of the old conversation for a moment, and refuses prompts. */
    renewed: () => until(async () => {
      const { entry } = await pane.status()
      return entry?.agent.run_id === `opencode:${entry?.agent.session_id}`
    }, "Yinz to name the new run", { explain: pane.describe }),
    state: (wanted, options) => until(async () => {
      const status = await pane.status()
      return status.state === wanted && status
    }, `Yinz to show ${wanted}`, { ...options, explain: pane.describe }),

    /** Everything the hook reported so far, with the exit code of the real `yinz`. */
    reports() {
      const file = join(reports, number)
      if (!existsSync(file)) return []
      return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
    },
    /** Lose the next report of this event, as when Yinz misses its own deadline of one second. */
    drop: (name) => writeFileSync(join(reports, `${number}.drop`), name),
    hooks: () => pane.reports().map((report) => report.hook),
    names: () => pane.hooks().map((hook) => hook.hook_event_name),

    /** The archived timeline of the conversation. */
    async archive(session) {
      session ??= (await pane.status()).session
      return (await box.json(["agent", "run", `opencode:${session}`, "--limit", "200"])).entries
    },

    /** What OpenCode's server says about the conversation that Yinz shows. */
    async truth(session) {
      session ??= (await pane.status()).session
      return pane.look(session).catch((error) => {
        // `/new` removes an unused conversation.
        if (error.message.includes(": 404 ")) return { session, family: [session], active: [], state: "Gone" }
        throw error
      })
    },
    async look(session) {
      if (!session) return { state: "Idle" }
      const family = [session]
      for (const parent of family) {
        for (const child of await box.api("GET", `/session?parentID=${parent}&limit=100`)) family.push(child.id)
      }
      const active = await box.api("GET", "/session/active")
      const permissions = (await Promise.all(family.map((id) => box.api("GET", `/session/${id}/permission`)))).flat()
      const forms = (await Promise.all(family.map((id) => box.api("GET", `/session/${id}/form`)))).flat()
      const shared = await box.api("GET", `/form?location[directory]=${encodeURIComponent(cwd)}`)
      const jobs = await box.api("GET", `/experimental/job?sessionID=${session}&descendants=true`)
      const waits = new Set([...permissions, ...forms, ...shared.filter((form) => form.sessionID === "global")].map((request) => request.id))
      return {
        session, family, permissions, forms, shared,
        background: family.slice(1).some((id) => active[id]) || jobs.some((job) => job.status === "running" && !job.persistent),
        active: Object.keys(active).filter((id) => family.includes(id)),
        state: waits.size ? "Waiting" : active[session] ? "Busy" : "Idle",
      }
    },
    /** Yinz and OpenCode must come to agree, and then stay agreed. */
    async agrees(session, { timeout = 6_000, stable = 500 } = {}) {
      let since
      let last
      return until(async () => {
        const [status, truth] = await Promise.all([pane.status(), pane.truth(session)])
        const background = !!status.entry?.background
        last = { yinz: status.state, background, session: status.session, opencode: truth.state, work: truth.background, active: truth.active }
        // During a turn, the turn's next report brings news of background work.
        const same = status.state === truth.state && (truth.state !== "Idle" || background === !!truth.background) && (!session || status.session === session)
        if (!same) since = undefined
        else since ??= Date.now()
        return since && Date.now() - since >= stable && { ...truth, status }
      }, "Yinz to agree with OpenCode", { timeout, explain: async () => `${JSON.stringify(last)}\n${await pane.describe()}` })
    },

    /** For error messages. */
    async describe() {
      const [screen, status] = await Promise.all([pane.screen(), pane.status()])
      const recent = pane.reports().slice(-14).map(({ code, hook }) => {
        const extra = [hook.source, hook.tool_name, hook.prompt, hook.message].filter(Boolean).join(" ").slice(0, 60)
        return `  ${hook.hook_event_name}${hook.archive_only ? " (archive only)" : ""} ${extra}${code ? ` [exit ${code}]` : ""}`
      })
      const lines = screen.split("\n").map((line) => line.trimEnd()).filter((line) => line.trim() && line.trim() !== "┃")
      return `Yinz: ${status.state}, ready ${status.ready} (${status.notReady}), session ${status.session}\n`
        + `Last reports:\n${recent.join("\n")}\nScreen:\n${lines.slice(-24).join("\n")}`
    },
    /** End OpenCode and the pane, as closing a tab does. */
    close() {
      pane.closed = true
      return box.cli(["action", "close-pane", "--pane-id", id])
    },
    /** End OpenCode without warning. Yinz keeps the pane of an agent that failed. */
    kill() {
      for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
        try {
          const variables = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")
          const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")
          if (variables.includes(`HOME=${box.env.HOME}`) && variables.includes(`YINZ_PANE_ID=${number}`)
            && command[0].endsWith("opencode") && !command.includes("serve")) process.kill(Number(pid), "SIGKILL")
        } catch {}
      }
    },
  }
  return pane
}
