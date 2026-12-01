//! B3 · Fence, through the binary: MCP `kula_fence_explain` answers with the
//! full chain and agrees with the verdicts the CLI reports. The unit and property tests for
//! the exact verdicts, the interval tree and the bash wall live in
//! `src/guard.rs`'s test module, next to the code they test.

use serde_json::{json, Value};
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

const KULA: &str = env!("CARGO_BIN_EXE_kula");

fn write(dir: &Path, rel: &str, body: &str) {
    let p = dir.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, body).unwrap();
}

fn git(dir: &Path, args: &[&str]) {
    let ok = Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
    assert!(ok.status.success(), "git {:?}: {}", args, String::from_utf8_lossy(&ok.stderr));
}

/// One MCP `tools/call` over stdio: initialize, call, read the reply's text payload.
fn mcp_call(dir: &Path, tool: &str, args: Value) -> Value {
    let init = json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": { "clientInfo": { "name": "b3-test" }, "protocolVersion": "2025-06-18" }
    });
    let call = json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": { "name": tool, "arguments": args }
    });
    let mut child = Command::new(KULA)
        .arg("-C")
        .arg(dir)
        .arg("mcp")
        .env("NO_COLOR", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("spawn kula mcp");
    {
        let stdin = child.stdin.as_mut().unwrap();
        writeln!(stdin, "{init}").unwrap();
        writeln!(stdin, "{call}").unwrap();
    }
    drop(child.stdin.take());
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "kula mcp exited {}", out.status);
    let text = String::from_utf8_lossy(&out.stdout);
    let reply = text
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .find(|r| r.get("id") == Some(&json!(2)))
        .expect("no reply for tools/call");
    serde_json::from_str(reply.pointer("/result/content/0/text").and_then(|v| v.as_str()).expect("text content")).expect("tool payload")
}

#[test]
fn mcp_fence_explain_serves_the_chain() {
    let t = tempfile::tempdir().unwrap();
    let d = t.path();
    git(d, &["init", "-q", "-b", "main"]);
    git(d, &["config", "user.name", "Tester"]);
    git(d, &["config", "user.email", "t@example.com"]);
    write(d, "kula.toml", "[[guard]]\npaths = [\"certs/**\"]\nlevel = \"locked\"\nreason = \"the DBA owns the keys\"\n");
    write(d, "certs/k.txt", "x\n");
    write(d, "src/free.rs", "pub fn f() {}\n");
    git(d, &["add", "-A"]);
    git(d, &["commit", "-qm", "initial"]);
    let v = mcp_call(d, "kula_fence_explain", json!({ "target": "certs/k.txt" }));
    assert_eq!(v["verdict"]["level"], "locked", "{v}");
    assert_eq!(v["verdict"]["reason"], "the DBA owns the keys", "{v}");
    assert!(v["repo"].as_array().is_some_and(|a| !a.is_empty()), "the repo layer lists its hits: {v}");
}
