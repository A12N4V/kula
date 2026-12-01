//! B4: the MCP tool kula_seats returns the seat set and its lint verdicts. The seat-lint fixture is copied into a tempdir –
//! never the repo's own kula.toml.

use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use serde_json::Value;

const KULA: &str = env!("CARGO_BIN_EXE_kula");
const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/seat-lint");

/// The fixture repo: a disposable kula.toml, one skill, one MCP server, notes.
fn seat_repo() -> tempfile::TempDir {
    let t = tempfile::tempdir().unwrap();
    let src = Path::new(FIXTURE);
    let mut stack = vec![src.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for e in std::fs::read_dir(&dir).unwrap().flatten() {
            let p = e.path();
            let rel = p.strip_prefix(src).unwrap();
            if p.is_dir() {
                stack.push(p);
            } else {
                let to = t.path().join(rel);
                std::fs::create_dir_all(to.parent().unwrap()).unwrap();
                std::fs::copy(&p, &to).unwrap();
            }
        }
    }
    // kula needs a git repo: init one around the fixture.
    let ok = Command::new("git").arg("-C").arg(t.path()).args(["init", "-q", "-b", "main"]).output().unwrap();
    assert!(ok.status.success(), "git init failed");
    let ok = Command::new("git").arg("-C").arg(t.path()).args(["add", "-A"]).output().unwrap();
    assert!(ok.status.success(), "git add failed");
    let ok = Command::new("git")
        .arg("-C")
        .arg(t.path())
        .args(["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-qm", "fixture"])
        .output()
        .unwrap();
    assert!(ok.status.success(), "git commit failed: {}", String::from_utf8_lossy(&ok.stderr));
    t
}

/// kula_seats with no arguments, exactly as an editor that doesn't set a flag.
fn mcp_call_seats(dir: &Path) -> Value {
    let init = serde_json::json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": { "clientInfo": { "name": "b4-test" }, "protocolVersion": "2025-06-18" }
    });
    let call = serde_json::json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": { "name": "kula_seats", "arguments": { "render": false } }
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
    let reply = replies.iter().find(|r| r.get("id") == Some(&serde_json::json!(2))).expect("no reply for tools/call");
    serde_json::from_str(reply.pointer("/result/content/0/text").and_then(|v| v.as_str()).expect("text content"))
        .expect("kula_seats payload")
}

/// One seat set, one lint verdict, through MCP `kula_seats`.
#[test]
fn mcp_kula_seats_lists_and_lints() {
    std::env::set_var("KULA_NO_AGENT", "1");
    let t = seat_repo();
    let mcp = mcp_call_seats(t.path());
    let ms = mcp["seats"].as_array().expect("seats array").clone();
    // The fixture lints clean (CLI check is skipped under KULA_NO_AGENT).
    assert!(ms.iter().all(|s| s["ok"] == Value::Bool(true)), "fixture must lint clean: {ms:?}");
    assert!(ms.iter().any(|s| s["seat"] == "lint/alpha"), "fixture seat alpha present: {ms:?}");
    assert!(ms.iter().all(|s| s["lint"].is_array()), "every seat carries its lint list: {ms:?}");
}
