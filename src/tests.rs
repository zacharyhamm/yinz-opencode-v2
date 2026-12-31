use super::*;
use yinz_plugin_sdk::{
    Actor, TypedReply,
    testing::{Harness, parent},
    types::agent::{AgentHook, AgentState, HookOutcome, provider::expand_args, tool_capture},
};

#[test]
fn registers_the_provider_on_load() -> Result<(), yinz_plugin_sdk::Error> {
    let provider = provider().expect("valid provider");
    let mut harness = Harness::start(OpenCode, parent())?;
    harness.expect(
        PluginCommand::RegisterAgentProvider(provider.clone()),
        TypedReply::AgentProviders(vec![provider]),
    )?;
    let actor = Actor {
        id: 1,
        generation: None,
    };
    harness.load(actor, BTreeMap::new(), false)?;
    harness.verify()
}

#[test]
fn provider_json_matches_its_sources() {
    assert!(PROVIDER.len() <= 65_536);
    let mut expected: AgentProvider =
        serde_json::from_str(include_str!("../provider.base.json")).expect("base provider");
    let actual = provider().expect("valid provider");
    expected.hooks = actual.hooks.clone();
    assert_eq!(actual, expected, "run node scripts/build-provider.mjs");
    let content: Vec<_> = actual
        .hooks
        .iter()
        .map(|hook| hook.content.as_str())
        .collect();
    assert_eq!(
        content,
        [
            include_str!("../hook/index.js"),
            include_str!("../hook/tui.js")
        ],
        "run node scripts/build-provider.mjs"
    );
}

#[test]
fn an_opening_prompt_that_starts_with_a_dash_is_not_an_option() {
    // OpenCode rejects `--prompt` followed by a separate argument that starts with a dash.
    let provider = provider().expect("valid provider");
    assert_eq!(
        expand_args(&provider.launch.prompt_args, "- fix the list"),
        ["--prompt=- fix the list"]
    );
}

#[test]
fn message_display_parts_parse_as_complete_batches() {
    let batches: Vec<_> =
        serde_json::from_str(include_str!("../hook/fixtures/message-display.json"))
            .expect("serialized MessageDisplay hooks");
    let expected = [
        ("msg_progress:0", "Checking the files.", false),
        ("msg_reply:0", "First part.", true),
        ("msg_reply:1", "Second part.", true),
    ];
    assert_eq!(batches.len(), expected.len());
    for (batch, (id, text, archive_only)) in batches.into_iter().zip(expected) {
        let hook = AgentHook::from_flat(batch).expect("valid MessageDisplay hook");
        assert_eq!(hook.hook_event_name(), "MessageDisplay");
        assert_eq!(hook.turn_id(), Some("exec_1"));
        assert_eq!(hook.final_batch(), Some(true));
        assert_eq!(hook.index(), Some(0));
        assert_eq!(hook.message_id(), Some(id));
        assert_eq!(hook.delta(), Some(text));
        assert_eq!(hook.archive_only(), archive_only);
    }
}

fn archive_turn() -> Vec<AgentHook> {
    let hooks: Vec<_> = serde_json::from_str(include_str!("../hook/fixtures/turn.json")).unwrap();
    hooks
        .into_iter()
        .map(|flat| AgentHook::from_flat(flat).expect("valid OpenCode hook"))
        .collect()
}

#[test]
fn prompts_and_reply_share_an_archive_turn_and_only_the_composer_reports_idle() {
    let hooks = archive_turn();
    let prompts: Vec<_> = hooks.iter().filter_map(AgentHook::prompt_text).collect();
    assert_eq!(prompts, ["inspect", "also check cwd"]);
    let mut states = Vec::new();
    for hook in &hooks {
        assert_eq!(hook.session_id(), "ses_a");
        assert_eq!(hook.prompt_id(), None);
        if hook.is_worker() {
            assert_eq!(hook.agent_id(), Some("ses_kid"));
            assert_eq!(hook.turn_id(), None);
            assert!(hook.archive_only());
        } else if hook.hook_event_name() != "SessionStart" {
            // The 0.1.7 agent service resolves the archive turn in this order.
            assert_eq!(hook.prompt_id().or(hook.turn_id()), Some("exec_1"));
        }
        if hook.archive_only() {
            assert_eq!(hook.outcome("opencode"), HookOutcome::Nothing);
        }
        if let HookOutcome::Reported(info) = hook.outcome("opencode") {
            states.push((hook.hook_event_name(), info.state));
        }
    }
    assert_eq!(
        states,
        [
            ("UserPromptSubmit", AgentState::Busy),
            ("UserPromptSubmit", AgentState::Busy),
            ("PreToolUse", AgentState::Busy),
            ("PreToolUse", AgentState::Busy),
            ("PermissionRequest", AgentState::Waiting),
            ("ElicitationResult", AgentState::Busy),
            ("PostToolUseFailure", AgentState::Busy),
            ("PostToolUse", AgentState::Busy),
            ("PreInvocation", AgentState::Busy),
            ("SessionStart", AgentState::Idle),
        ]
    );
    let stop = hooks
        .iter()
        .find(|h| h.hook_event_name() == "Stop")
        .unwrap();
    assert!(stop.archive_only());
    assert_eq!(stop.last_assistant_message(), Some("done"));
}

#[test]
fn reused_tool_ids_produce_distinct_captures_and_matching_results() {
    let hooks = archive_turn();
    let mut calls: BTreeMap<String, &AgentHook> = BTreeMap::new();
    let mut identities = std::collections::BTreeSet::new();
    for hook in &hooks {
        if hook.hook_event_name() == "PermissionRequest" {
            let call = calls.get(hook.tool_use_id().unwrap()).unwrap();
            assert_eq!(call.tool_input(), hook.tool_input());
            assert_eq!(call.tool_input().unwrap()["command"], "pwd");
            assert!(!call.is_worker());
        }
        let Some(capture) = tool_capture::prepare("opencode", hook) else {
            continue;
        };
        assert!(identities.insert(capture.identity.unwrap()));
        let id = capture.call_id.unwrap();
        assert_eq!(Some(id.as_str()), hook.tool_use_id());
        if capture.status == "requested" {
            assert!(calls.insert(id, hook).is_none());
        } else {
            let call = calls.remove(&id).expect("matching open tool call");
            assert_eq!(call.tool_name(), hook.tool_name());
            assert_eq!(call.tool_input(), hook.tool_input());
            assert_eq!(call.agent_id(), hook.agent_id());
        }
    }
    assert!(calls.is_empty());
    assert_eq!(identities.len(), 6);
}
