// The model and effort that Yinz launches with, and skills.
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { say } from "./lib/model.mjs"
import { assert, sleep, suite, until } from "./lib/scenario.mjs"

const model = (name, efforts) => ({
  name, capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 10_000_000, output: 4_000 },
  variants: efforts.map((id) => ({ id })),
})
const models = { m1: model("M1", ["low", "high"]), m2: model("M2", ["low", "high"]), plain: model("Plain", []) }

/** The model and effort of the turn that answered last. */
async function used(pane, api) {
  const { session } = await pane.agrees()
  const { model } = await api("GET", `/session/${session}`)
  return [model.id, model.variant === "default" ? undefined : model.variant]
}

suite("launch options", { models }, (scenario) => {
  for (const [flags, expected] of [
    [["--model", "mock/m2"], ["m2", undefined]],
    [["--model", "m2", "--effort", "high"], ["m2", "high"]],
    [["--effort", "low"], ["m1", "low"]],
  ]) {
    scenario(`${flags.join(" ")} applies before the first prompt`, async ({ spawn, api, model }) => {
      const pane = await spawn({ flags })
      const text = `hello ${flags.join(" ")}`
      model.on(text, say("hi"))
      assert.equal((await pane.prompt(text)).outcome, "completed")
      assert.deepEqual(await used(pane, api), expected)
      const start = pane.hooks().find((hook) => hook.hook_event_name === "UserPromptSubmit")
      assert.deepEqual([start.model, start.effort], [`mock/${expected[0]}`, expected[1]])
      // A new conversation keeps them.
      await pane.prompt("/new")
      await pane.renewed()
      assert.equal((await pane.prompt("again")).outcome, "completed")
      assert.deepEqual(await used(pane, api), expected)
    })

    scenario(`${flags.join(" ")} applies to an opening prompt`, async ({ spawn, api, model }) => {
      const text = `open ${flags.join(" ")} & more`
      model.on(text, say("opened"))
      const pane = await spawn({ flags, args: [`--prompt=${text}`], ready: false })
      await until(() => pane.names().includes("Stop"), "the answer", { timeout: 12_000, explain: pane.describe })
      assert.deepEqual(await used(pane, api), expected)
      assert.deepEqual(pane.hooks().filter((hook) => hook.prompt).map((hook) => hook.prompt), [text])
      assert.equal(model.requests.filter((request) => request.key === text && request.tools).length, 1)
    })
  }

  scenario("an opening prompt still runs a command or attaches a skill", async ({ spawn, model, project }) => {
    const cwd = project()
    mkdirSync(join(cwd, ".opencode/skills/knit"), { recursive: true })
    writeFileSync(join(cwd, ".opencode/skills/knit/SKILL.md"), "---\nname: knit\ndescription: How to knit\n---\nKNITTING RULES\n")
    const asked = (text) => model.requests.find((request) => request.tools && JSON.stringify(request.messages).includes(text))
    const open = async (text, mark) => {
      const pane = await spawn({ cwd, flags: ["--model", "mock/m2"], args: [`--prompt=${text}`], ready: false })
      await until(() => pane.names().includes("Stop"), "the answer", { timeout: 12_000, explain: pane.describe })
      return JSON.stringify(asked(mark).messages)
    }
    const [command, skill] = await Promise.all([open("/review LAUNCH-COMMAND", "LAUNCH-COMMAND"), open("use @knit for LAUNCH-SKILL", "LAUNCH-SKILL")])
    assert.ok(!command.includes("/review LAUNCH-COMMAND"), command.slice(0, 300))
    assert.match(command, /code reviewer/)
    assert.match(skill, /KNITTING RULES/)
  })

  scenario("a resumed conversation switches", async ({ spawn, api }) => {
    const first = await spawn()
    await first.prompt("hello")
    const { session } = await first.status()
    assert.deepEqual(await used(first, api), ["m1", undefined])
    await first.close()
    const pane = await spawn({ cwd: first.cwd, flags: ["--model", "mock/m2", "--effort", "low"], args: ["--session", session] })
    assert.equal((await pane.prompt("back again")).outcome, "completed")
    assert.equal((await pane.status()).session, session)
    assert.deepEqual(await used(pane, api), ["m2", "low"])
  })

  for (const how of ["--session", "--continue"]) {
    scenario(`a conversation resumed with ${how} switches before its opening prompt`, async ({ spawn, api, model }) => {
      const first = await spawn()
      await first.prompt("hello")
      const { session } = await first.status()
      await first.close()
      const text = model.on(`resume with ${how}`, say("resumed"))
      const args = [...(how === "--session" ? [how, session] : [how]), `--prompt=${text}`]
      const pane = await spawn({ cwd: first.cwd, flags: ["--model", "mock/m2"], args, ready: false })
      await until(() => pane.names().includes("Stop"), "the answer", { timeout: 12_000, explain: pane.describe })
      assert.deepEqual(await used(pane, api), ["m2", undefined])
      assert.equal(pane.hooks().find((hook) => hook.prompt).model, "mock/m2")
      assert.equal(model.requests.filter((request) => request.key === text && request.tools).length, 1)
      assert.ok(!(await pane.screen()).split("\n").slice(-6).join("\n").includes(text), await pane.describe())
    })
  }

  scenario("a model that does not exist is not replaced in silence", async ({ spawn, model }) => {
    const pane = await spawn({ flags: ["--model", "mock/nope"], args: ["--prompt=UNKNOWN MODEL"], ready: false })
    await until(() => pane.names().includes("StopFailure"), "the failure", { timeout: 12_000, explain: pane.describe })
    assert.ok(!model.requests.some((request) => request.text.includes("UNKNOWN MODEL")))
  })

  scenario("a conversation that only got its model is removed when nobody used it", async ({ spawn, api }) => {
    const pane = await spawn({ flags: ["--model", "mock/m2"] })
    const count = async () => (await api("GET", `/session?directory=${encodeURIComponent(pane.cwd)}&limit=100`)).length
    assert.equal(await count(), 1)
    await pane.prompt("/new")
    await pane.renewed()
    await until(async () => await count() === 1, "the first conversation to be removed", { explain: count })
    await pane.close()
    await until(async () => await count() === 0, "the second conversation to be removed", { explain: count })
  })

  scenario("a model chosen later survives a new conversation", async ({ spawn, api }) => {
    const pane = await spawn({ flags: ["--model", "mock/m2"] })
    await pane.prompt("hello")
    const { session } = await pane.status()
    await api("POST", `/session/${session}/model`, { model: { providerID: "mock", id: "m1" } })
    await sleep(300)
    await pane.prompt("/new")
    await pane.renewed()
    assert.equal((await pane.prompt("again")).outcome, "completed")
    assert.deepEqual(await used(pane, api), ["m1", undefined])
  })

  scenario("Yinz installs its skills where OpenCode reads them", async ({ box, cli, api, project }) => {
    const result = await cli(["skills", "install", "--agent", join(box.dir, "plugin/plugin.kdl")])
    assert.equal(result.code, 0, result.stderr)
    assert.ok(existsSync(join(box.env.XDG_CONFIG_HOME, "opencode/skills/yinz-agents/SKILL.md")), result.stdout)
    const cwd = project()
    await until(async () => (await api("GET", `/skill?location[directory]=${encodeURIComponent(cwd)}`)).some((skill) => /yinz-agents/.test(skill.path ?? skill.name)), "OpenCode to list them")
  })

  scenario("Yinz offers OpenCode as a workflow worker", async ({ json }) => {
    assert.ok((await json(["agent", "launch-support", "--json"])).prompt_kinds.includes("opencode"))
  })
})

// OpenCode shows what fails in any pane of its server, in place of the message before. So this one
// has a server of its own.
suite("launch messages", { models }, (scenario) => {
  scenario("an effort that the model lacks is reported and left out", async ({ spawn, api }) => {
    const pane = await spawn({ flags: ["--model", "mock/plain", "--effort", "high"], ready: false })
    await pane.shows("has no effort high")
    await pane.ready()
    assert.equal((await pane.prompt("hello")).outcome, "completed")
    assert.deepEqual(await used(pane, api), ["plain", undefined])
  })
})
