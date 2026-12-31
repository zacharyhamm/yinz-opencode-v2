// Questions, permission requests and slash commands from Yinz's web app.
import { call, question, say, shell, subagent } from "./lib/model.mjs"
import { assert, sleep, suite, until } from "./lib/scenario.mjs"
import { openWeb } from "./lib/web.mjs"

const permissions = ["shell", "helper_echo"].map((action) => ({ action, resource: "*", effect: "ask" }))

suite("web app", { web: true, mcp: true, permissions }, (scenario) => {
  let web
  const app = (box) => web ??= openWeb(box)
  const ran = (pane) => pane.names().includes("PostToolUse")
  const reply = (model, key) => model.requests.findLast((request) => request.key === key)?.messages.at(-1).content

  scenario("allowing a tool runs it, once", async ({ box, spawn, model }) => {
    const [web, pane] = await Promise.all([app(box), spawn()])
    model.on("W-ALLOW", shell("echo first"), shell("echo second"), say("both ran"))
    await pane.prompt("W-ALLOW", { wait: false })
    await pane.state("Waiting")
    const first = await web.pending(pane, "pending_permission")
    assert.equal(first.pending.permission.name, "Bash")
    assert.match(JSON.stringify(first.pending.permission), /echo first/)
    await web.answer(first, { decision: "allow" })
    const second = await until(async () => {
      const view = await web.pending(pane, "pending_permission")
      return view.pending.token !== first.pending.token && view
    }, "the second request", { explain: pane.describe })
    assert.match(JSON.stringify(second.pending.permission), /echo second/)
    await assert.rejects(web.answer(first, { decision: "allow" }), "an old request cannot be answered again")
    await web.answer(second, { decision: "allow" })
    await pane.state("Idle")
    await pane.agrees()
  })

  scenario("denying a tool does not run it", async ({ box, spawn, model }) => {
    const [web, pane] = await Promise.all([app(box), spawn()])
    model.on("W-DENY", shell("touch denied"), say("fine"))
    await pane.prompt("W-DENY", { wait: false })
    await pane.state("Waiting")
    await web.answer(await web.pending(pane, "pending_permission"), { decision: "deny" })
    await pane.state("Idle")
    await pane.agrees()
    assert.ok(!ran(pane))
  })

  scenario("a call from a program shows its arguments", async ({ box, spawn, model }) => {
    const [web, pane] = await Promise.all([app(box), spawn()])
    model.on("W-ARGS", call("execute", { code: "return await tools.helper.echo({ target: 'production' })" }), say("called"))
    await pane.prompt("W-ARGS", { wait: false })
    await pane.state("Waiting")
    const view = await web.pending(pane, "pending_permission")
    assert.equal(view.pending.permission.name, "helper_echo")
    assert.match(JSON.stringify(view.pending.permission), /target.*production/)
    await web.answer(view, { decision: "allow" })
    await pane.state("Idle")
    await pane.agrees()
  })

  scenario("an answer in the terminal closes the request in the web app", async ({ box, spawn, model }) => {
    const [web, pane] = await Promise.all([app(box), spawn()])
    model.on("W-TERM", shell("echo hi"), say("ran"))
    await pane.prompt("W-TERM", { wait: false })
    await pane.state("Waiting")
    const view = await web.pending(pane, "pending_permission")
    await pane.keys("Enter")
    await pane.state("Idle")
    await assert.rejects(web.answer(view, { decision: "deny" }))
    assert.equal((await web.view(pane)).live?.pending_permission ?? null, null)
    await pane.agrees()
  })

  scenario("a subagent's request can be allowed", async ({ box, spawn, model }) => {
    const [web, pane] = await Promise.all([app(box), spawn()])
    model.on("W-KID", shell("echo kid"), say("kid ran"))
    model.on("W-TOP", subagent("W-KID"), say("waiting"))
    await pane.prompt("W-TOP", { wait: false })
    await pane.state("Waiting")
    await web.answer(await web.pending(pane, "pending_permission"), { decision: "allow" })
    await pane.state("Idle")
    await pane.agrees()
  })

  scenario("a question takes a choice, several choices and typed text", async ({ box, spawn, model }) => {
    const [web, pane] = await Promise.all([app(box), spawn()])
    const options = [{ label: "Red", description: "warm" }, { label: "Blue", description: "cool" }]
    model.on("W-ASK", call("question", { questions: [
      { question: "Which one?", header: "One", options },
      { question: "Which ones?", header: "Many", options, multiple: true },
      { question: "Or what else?", header: "Else", options },
    ] }), say("thanks"))
    await pane.prompt("W-ASK", { wait: false })
    await pane.state("Waiting")
    const view = await web.pending(pane, "pending_question")
    assert.deepEqual(view.pending.questions.map((item) => [item.question, item.multiple]), [["Which one?", false], ["Which ones?", true], ["Or what else?", false]])
    await web.answer(view, { answers: [
      { id: "q0", choices: [1], text: null }, { id: "q1", choices: [0, 1], text: "Green" }, { id: "q2", choices: [], text: "Mauve" },
    ] })
    await pane.state("Idle")
    await pane.agrees()
    assert.match(JSON.stringify(reply(model, "W-ASK")), /Blue.*Red.*Blue.*Green.*Mauve/)
  })

  scenario("a form of an MCP server can be answered", async ({ box, spawn, model }) => {
    const [web, pane] = await Promise.all([app(box), spawn()])
    model.on("W-FORM", call("execute", { code: "return await tools.helper.ask({})" }), say("form done"))
    await pane.prompt("W-FORM", { wait: false })
    await pane.state("Waiting")
    const view = await web.pending(pane, "pending_question")
    assert.match(view.pending.questions[0].question, /helper is requesting input: Who is asking\?\s+Your name/)
    await web.answer(view, { answers: view.pending.questions.map(({ id }) => ({ id, choices: [], text: "Zed" })) })
    await pane.state("Idle")
    await pane.agrees()
    assert.match(JSON.stringify(reply(model, "W-FORM")), /Zed/)
  })

  scenario("slash commands work with and without arguments", async ({ box, spawn }) => {
    const [web, pane] = await Promise.all([app(box), spawn()])
    await pane.prompt("hello")
    const first = (await pane.status()).session
    await web.send(pane, "/rename A better\nname")
    await until(async () => (await box.api("GET", `/session/${first}`)).title?.startsWith("A better"), "the new title", { explain: pane.describe })
    await sleep(3_200)
    await web.send(pane, "/new")
    const next = await until(async () => {
      const { session } = await pane.status()
      return session && session !== first && session
    }, "a new conversation", { explain: pane.describe })
    assert.equal((await pane.prompt("after")).outcome, "completed")
    assert.equal((await pane.status()).session, next)
    assert.deepEqual(pane.hooks().filter((hook) => hook.prompt).map((hook) => hook.prompt), ["hello", "after"])
  })
})
