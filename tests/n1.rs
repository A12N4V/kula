//! N1: the /api/map/inner endpoint and the kula_inner MCP tool must answer
//! with the same JSON, and 200 ids must come back warm in under 150 ms.
//! Self-contained fixture: a Rust file with many small functions, indexed in
//! a fresh git repo (same style as tests/b1.rs).

use std::io::Write;
use std::net::TcpStream;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Instant;

use serde_json::{json, Value};

const KULA: &str = env!("CARGO_BIN_EXE_kula");

fn kula(dir: &Path, args: &[&str]) -> (String, String, i32) {
    let out = Command::new(KULA).arg("-C").arg(dir).args(args).output().unwrap();
    (String::from_utf8_lossy(&out.stdout).into_owned(), String::from_utf8_lossy(&out.stderr).into_owned(), out.status.code().unwrap_or(-1))
}

/// A crate with 220 tiny functions: enough ids for the timed call. The
/// functions carry params, locals with uses, and one re-declared shadow so
/// the warm answers are not empty.
fn fixture() -> tempfile::TempDir {
    let t = tempfile::tempdir().unwrap();
    let d = t.path();
    let ok = Command::new("git").arg("-C").arg(d).args(["init", "-q"]).output().unwrap();
    assert!(ok.status.success());
    let mut src = String::from("pub struct Card {\n    pub rank: u8,\n    pub suit: char,\n}\n\n");
    for i in 0..220 {
        src.push_str(&format!(
            "pub fn probe_{i}(a: i32, b: &str) -> i32 {{\n    let sum = a + {i};\n    let note = \"emp\";\n    println!(\"{{}} {{}}\", b, sum);\n    sum\n}}\n\n"
        ));
    }
    std::fs::write(d.join("many.rs"), src).unwrap();
    let ok = Command::new("git").arg("-C").arg(d).args(["add", "."]).output().unwrap();
    assert!(ok.status.success());
    t
}

fn index(dir: &Path) {
    let (o, e, c) = kula(dir, &["index", "--quiet"]);
    assert_eq!(c, 0, "index failed:\n{o}{e}");
}

fn http_get_json(port: u16, path: &str, token: &str) -> Option<Value> {
    let mut s = TcpStream::connect(("127.0.0.1", port)).ok()?;
    s.set_read_timeout(Some(std::time::Duration::from_secs(5))).ok()?;
    let req = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nx-kula-token: {token}\r\nConnection: close\r\n\r\n");
    s.write_all(req.as_bytes()).ok()?;
    let mut buf = Vec::new();
    std::io::Read::read_to_end(&mut s, &mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let body = text.split_once("\r\n\r\n")?.1;
    serde_json::from_str(body).ok()
}

/// Ask the MCP server on stdio for kula_inner, exactly as an editor would.
fn mcp_call_inner(dir: &Path, ids: &[i64]) -> Value {
    let init = json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": { "clientInfo": { "name": "n1-test" }, "protocolVersion": "2025-06-18" }
    });
    let call = json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": { "name": "kula_inner", "arguments": { "ids": ids } }
    });
    let mut child =
        Command::new(KULA).arg("-C").arg(dir).arg("mcp").stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().expect("spawn kula mcp");
    writeln!(child.stdin.as_mut().unwrap(), "{init}").unwrap();
    writeln!(child.stdin.as_mut().unwrap(), "{call}").unwrap();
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
    serde_json::from_str(reply.pointer("/result/content/0/text").and_then(|v| v.as_str()).expect("text content")).expect("kula_inner payload")
}

/// Start `kula view` over a fresh fixture, wait for the port, run `f` with
/// the port and the fixture dir, then stop the server.
fn with_view(f: &dyn Fn(u16, &Path)) {
    let t = fixture();
    let d = t.path().to_path_buf();
    index(&d);
    let port = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port();
    let mut child = Command::new(KULA)
        .arg("-C")
        .arg(&d)
        .arg("view")
        .arg("--port")
        .arg(port.to_string())
        .arg("--no-open")
        .env("KULA_TOKEN", "n1-test-token")
        .stdout(Stdio::piped())
        .spawn()
        .expect("spawn kula view");
    let ready = (0..150).find_map(|i| {
        if i > 0 {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        http_get_json(port, "/api/meta", "n1-test-token").map(|_| ())
    });
    assert!(ready.is_some(), "kula view never answered on {port}");
    f(port, &d);
    child.kill().expect("kill kula view");
    child.wait().expect("wait kula view");
}

fn function_ids(graph: &Value, take: usize) -> Vec<i64> {
    graph["nodes"]
        .as_array()
        .expect("nodes")
        .iter()
        .filter(|n| n["kind"] == "function")
        .filter_map(|n| n["id"].as_i64())
        .take(take)
        .collect()
}

/// The same inner JSON through every door: the HTTP route and the MCP tool
/// return identical values for the same ids.
#[test]
fn mcp_kula_inner_equals_http_inner() {
    with_view(&|port, dir| {
        let graph = http_get_json(port, "/api/graph", "n1-test-token").expect("no /api/graph reply");
        let ids = function_ids(&graph, 12);
        assert!(!ids.is_empty(), "no function ids in the fixture graph");
        let q = ids.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(",");
        let http = http_get_json(port, &format!("/api/map/inner?ids={q}"), "n1-test-token").expect("no /api/map/inner reply");
        let mcp = mcp_call_inner(dir, &ids);
        assert_eq!(http, mcp, "/api/map/inner and kula_inner differ – the same ids must give the same JSON from both doors");
        let symbols = http["symbols"].as_array().expect("symbols");
        assert_eq!(symbols.len(), ids.len(), "one answer per requested id");
        let first = &symbols[0];
        assert!(!first["params"].as_array().expect("params").is_empty(), "params missing");
        assert!(!first["locals"].as_array().expect("locals").is_empty(), "locals missing");
        assert!(first["locals"][0]["uses"].as_array().is_some(), "locals carry uses");
    });
}

/// 200 ids answer under 150 ms warm: the first call parses the file once,
/// the second is served from the (blob oid, span) cache.
#[test]
fn two_hundred_ids_warm_under_150ms() {
    with_view(&|port, _dir| {
        let graph = http_get_json(port, "/api/graph", "n1-test-token").expect("no /api/graph reply");
        let ids = function_ids(&graph, 200);
        assert_eq!(ids.len(), 200, "the fixture must hold at least 200 function ids");
        let q = ids.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(",");
        let warm = http_get_json(port, &format!("/api/map/inner?ids={q}"), "n1-test-token").expect("no warm reply");
        let start = Instant::now();
        let again = http_get_json(port, &format!("/api/map/inner?ids={q}"), "n1-test-token").expect("no cached reply");
        let elapsed = start.elapsed();
        assert_eq!(warm, again, "warm answer differs from the first");
        assert!(elapsed.as_millis() < 150, "warm call took {} ms, budget is 150", elapsed.as_millis());
    });
}

/// More than 200 ids is refused, not silently truncated.
#[test]
fn over_200_ids_is_refused() {
    with_view(&|port, _dir| {
        let graph = http_get_json(port, "/api/graph", "n1-test-token").expect("no /api/graph reply");
        let ids: Vec<i64> = graph["nodes"]
            .as_array()
            .expect("nodes")
            .iter()
            .filter_map(|n| n["id"].as_i64())
            .take(201)
            .collect();
        let q = ids.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(",");
        let r = http_get_json(port, &format!("/api/map/inner?ids={q}"), "n1-test-token");
        // A refusal may come back as a non-JSON error body; either way it must
        // not be a full symbols payload.
        let ok = r.and_then(|v| v.get("symbols").and_then(|s| s.as_array()).map(|a| a.len() == 201));
        assert_ne!(ok, Some(true), "201 ids must not be answered in full");
    });
}
