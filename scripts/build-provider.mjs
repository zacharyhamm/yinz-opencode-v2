// Writes provider.json from provider.base.json and the files in hook/. Run after editing either.
import { readFileSync, writeFileSync } from "node:fs"

const root = new URL("../", import.meta.url)
const read = (path) => readFileSync(new URL(path, root), "utf8")
const hook = (file) => ({
  base: "config",
  path: `opencode/plugins/yinz/${file}`,
  marker: "yinz-opencode-v2-hook",
  content: read(`hook/${file}`),
})
const provider = { ...JSON.parse(read("provider.base.json")), hooks: ["index.js", "tui.js"].map(hook) }
const json = JSON.stringify(provider, null, 2) + "\n"
// `yinz hooks` refuses to read more than this.
if (Buffer.byteLength(json) > 65_536) throw new Error("provider.json exceeds 65,536 bytes")
writeFileSync(new URL("provider.json", root), json)
