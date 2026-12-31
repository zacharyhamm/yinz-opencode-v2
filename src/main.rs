//! Registers OpenCode v2 as a Yinz agent provider for as long as this plugin is loaded.
//!
//! Activity reporting lives in `hook/tui.js`, which OpenCode runs inside its own terminal UI.
//! `provider.json` carries that file, so `yinz hooks install` works without starting this binary.

use std::collections::BTreeMap;
use yinz_plugin_sdk::{Host, Plugin, PluginCommand, types::agent::provider::AgentProvider};

const PROVIDER: &str = include_str!("../provider.json");

fn provider() -> Result<AgentProvider, String> {
    let provider: AgentProvider =
        serde_json::from_str(PROVIDER).map_err(|error| format!("provider.json: {error}"))?;
    provider.validate()?;
    Ok(provider)
}

struct OpenCode;

impl Plugin for OpenCode {
    fn load(&mut self, _configuration: BTreeMap<String, String>, host: &mut Host<'_>) {
        let registered = provider().and_then(|provider| {
            host.command(PluginCommand::RegisterAgentProvider(provider))
                .map_err(|error| error.to_string())
        });
        match registered {
            Ok(_) => host.log("Registered the OpenCode provider"),
            Err(error) => host.log(&format!("Could not register OpenCode: {error}")),
        }
    }
}

fn main() -> Result<(), yinz_plugin_sdk::Error> {
    yinz_plugin_sdk::run(OpenCode)
}

#[cfg(test)]
mod tests;
