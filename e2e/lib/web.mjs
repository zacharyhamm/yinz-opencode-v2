// A minimal client of Yinz's web app, to answer requests as someone on a phone would.
import { randomUUID } from "node:crypto"
import { until } from "./sandbox.mjs"

export async function openWeb(box) {
  const secret = "e2e-web-password"
  const set = await box.cli(["set-password", "--password-stdin"], { input: `${secret}\n` })
  if (set.code) throw new Error(`Could not set the web password: ${set.stderr}`)
  const base = `http://127.0.0.1:${box.webPort}/api`
  let token
  async function request(method, path, body) {
    const response = await fetch(base + path, {
      method,
      headers: { origin: `http://127.0.0.1:${box.webPort}`, ...(token && { authorization: `Bearer ${token}` }), ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify(body),
    })
    const text = await response.text()
    if (!response.ok) throw Object.assign(new Error(`${method} ${path}: ${response.status} ${text.slice(0, 300)}`), { status: response.status })
    return JSON.parse(text)
  }
  token = (await until(() => request("POST", "/login", { password: secret, label: "e2e", remember: false }).catch(() => {}),
    "the web app to accept a login", { timeout: 15_000 })).token
  await until(() => request("GET", "/agents").catch(() => {}), "the web app to answer", { timeout: 15_000 })

  return {
    request,
    /** The web app's view of one pane. */
    async view(pane) {
      const row = (await request("GET", "/agents")).agents.find((agent) => agent.pane_id === pane.id)
      if (!row?.run) return
      const { run, ref: agent } = row
      const page = await request("GET", `/history?${new URLSearchParams({ run, agent: agent.id })}`)
      return { run, agent, live: page.live }
    },
    /** Wait for the open question (`pending_question`) or permission request (`pending_permission`). */
    async pending(pane, kind) {
      let last
      return until(async () => {
        const view = last = await this.view(pane).catch((error) => ({ error: String(error) }))
        const pending = view?.live?.[kind]
        return pending?.token && { ...view, pending }
      }, `the web app to show ${kind}`, { explain: () => JSON.stringify(last)?.slice(0, 1500) })
    },
    /** Send an answer. An error's `status` says how it was refused. */
    answer: ({ run, agent, pending }, submission) =>
      request("POST", "/agent/question/answer", { agent, run, submission: { token: pending.token, ...submission } }),
    async send(pane, text) {
      const { agent } = await this.view(pane)
      return request("POST", "/agent/prompt", { agent, submission_id: randomUUID(), text })
    },
  }
}
