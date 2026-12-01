//! B5: the MCP tool kula_events replays a run's events, with the seat filter
//! and from seq. See
//! docs/design/engines/activity.md.

use serde_json::{json, Value};
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

const KULA: &str = env!("CARGO_BIN_EXE_kula");

/// A repo with one run's scoped log already on disk: two seats, rising seqs.
fn repo5() -> tempfile::TempDir {
    let t = tempfile::tempdir().unwrap();
    let d = t.path();
    let ok = Command::new("git").arg("-C").arg(d).args(["init", "-q", "-b", "main"]).output().unwrap();
    assert!(ok.status.success(), "git init failed");
    let kd = d.join(".kula").join("runs");
    std::fs::create_dir_all(&kd).unwrap();
    let ev = |run: &str, seat: &str, seq: u64, ts: u64, kind: &str, msg: &str| json!({ "run": run, "seat": seat, "seq": seq, "ts": ts, "kind": kind, "msg": msg, "target": "src/a.rs", "path": "src/a.rs" });
    let mut lines = vec![];
    for (run, seat, seq, ts, kind, msg) in [
        ("p-1", "team/a", 1, 100, "turn", "turn 1"),
        ("p-1", "team/a", 2, 110, "tool", "sed -n 1,5p src/guard.rs"),
        ("p-1", "team/b", 1, 120, "turn", "turn b"),
        ("p-1", "team/a", 3, 130, "edit", "src/guard.rs"),
    ] {
        lines.push(ev(run, seat, seq, ts, kind, msg).to_string());
    }
    std::fs::write(kd.join("p-1.jsonl"), lines.join("\n") + "\n").unwrap();
    // The run is over: the route may compact it into the ledger.
    std::fs::write(
        d.join(".kula").join("runs").join("p-1.json"),
        json!({ "schema": 1, "id": "p-1", "plan": "p", "goal": "g", "trigger": "manual", "started": 1, "ended": 2, "base": "", "head": "", "state": "passed", "seats": [] })
            .to_string(),
    )
    .unwrap();
    t
}

/// kula_events with the given arguments, exactly as an editor that doesn't
/// set a flag.
fn mcp_call_events(dir: &Path, args: Value) -> Value {
    let init = json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": { "clientInfo": { "name": "b5-test" }, "protocolVersion": "2025-06-18" }
    });
    let call = json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": { "name": "kula_events", "arguments": args }
    });
    let mut child =
        Command::new(KULA).arg("-C").arg(dir).arg("mcp").stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().expect("spawn kula mcp");
    {
        let stdin = child.stdin.as_mut().unwrap();
        writeln!(stdin, "{init}").unwrap();
        writeln!(stdin, "{call}").unwrap();
    }
    drop(child.stdin.take());
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "kula mcp exited {}", out.status);
    let text = String::from_utf8_lossy(&out.stdout);
    let replies: Vec<Value> = text
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).unwrap_or_else(|e| panic!("bad mcp line {l:?}: {e}")))
        .collect();
    let reply = replies.iter().find(|r| r.get("id") == Some(&json!(2))).expect("no reply for tools/call");
    serde_json::from_str(reply.pointer("/result/content/0/text").and_then(|v| v.as_str()).expect("text content"))
        .expect("kula_events payload")
}

/// One event set through MCP `kula_events`: all seats, one seat, and from a
/// middle seq.
#[test]
fn mcp_kula_events_replays_runs() {
    std::env::set_var("KULA_NO_AGENT", "1");
    let t = repo5();
    let d = t.path();
    let mcp = mcp_call_events(d, json!({ "run": "p-1" }));
    let me = mcp["events"].as_array().expect("events array").clone();
    assert_eq!(me.len(), 4, "all four events: {me:?}");
    assert_eq!(me[0]["seat"], "team/a");
    assert_eq!(me[0]["seq"], 1);
    assert_eq!(me[3]["kind"], "edit");

    let seat = mcp_call_events(d, json!({ "run": "p-1", "seat": "team/a", "from": 2 }));
    let got: Vec<(String, u64)> =
        seat["events"].as_array().unwrap().iter().map(|e| (e["seat"].as_str().unwrap().into(), e["seq"].as_u64().unwrap())).collect();
    assert_eq!(got, vec![("team/a".into(), 2), ("team/a".into(), 3)], "from=2 replays the suffix");
}
