# OpenCode v2 for Yinz

Adds [OpenCode](https://opencode.ai) v2 as an agent in [Yinz](https://github.com/zacharyhamm/yinz):
launch it, see whether it is busy, idle or waiting for you, send it prompts and wait for the
answer, and keep its history.

Tested with Yinz 0.1.7 and OpenCode 2.5.1 and 2.7.0 on Linux. It does not support OpenCode v1.

## Install

You need Rust. Yinz builds the plugin when it first loads it.

1. Add the plugin to `~/.config/yinz/config.kdl`. Put each line in the block of that name if you
   already have one.

   ```kdl
   plugins {
       opencode location="file:~/yinz-opencode-v2/plugin.kdl" {
           shared true
       }
   }
   load_plugins {
       "opencode"
   }
   ```

2. Install the hook on every machine where you run OpenCode, including SSH hosts:

   ```sh
   yinz hooks install --agent ~/yinz-opencode-v2/plugin.kdl
   ```

   It writes `index.js` and `tui.js` to `~/.config/opencode/plugins/yinz/`. OpenCode finds them
   there without a settings change.

3. Start a new Yinz session, and restart any OpenCode that is already open.

`yinz hooks status --agent …` shows whether the hook is current. `yinz hooks uninstall --agent …`
removes it.

## Use

```sh
yinz agent spawn --kind opencode
yinz agent prompt terminal_7 "Explain this repository" --wait
```

The `auto` and `skip` permission modes both start OpenCode with `--auto`.

## Good to know

- **Empty conversations.** Yinz sends prompts to a conversation, but OpenCode has none until the
  first prompt. In panes that Yinz launches as agents, the hook opens an empty one and removes it
  on exit if it was not used. Set `YINZ_OPENCODE_EAGER_SESSION=0` to turn this off. You must then
  type the first prompt yourself, as you do in an OpenCode started from a shell or after `/new`.
- **F20.** Yinz presses F20 before each prompt it sends. The hook makes that key clear the draft,
  close an open dialog and leave `!` shell mode. OpenCode's own clear key, Ctrl+C, quits when the
  prompt is empty.
- **No prompts while busy.** Yinz refuses to send a prompt during a turn. You can still type one.
- **Model and effort.** OpenCode v2 has no flags for them, so choose them inside OpenCode.
- **Subagents** count as part of the conversation that started them.

## Develop

| Path | Contents |
| --- | --- |
| `hook/tui.js` | Runs in OpenCode's terminal UI and reports to the pane. Most of the code is here. |
| `hook/index.js` | The server half that OpenCode requires. It does nothing. |
| `provider.base.json` | How to launch, resume and type into OpenCode. |
| `provider.json` | Generated from the files above. Do not edit it. |
| `src/main.rs` | Registers `provider.json` with Yinz. |

After a change:

```sh
node scripts/build-provider.mjs
node --test hook/
cargo test --locked
cargo build --release --locked --bin yinz-opencode
yinz hooks install --agent ./plugin.kdl
yinz plugins reload opencode
```
