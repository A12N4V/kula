//! `kula view` – local HTTP server with the embedded web UI.
//!
//! Security model: binds to 127.0.0.1 only, rejects non-localhost Host headers
//! (DNS rebinding) and requires a per-session token that is injected into the
//! served page, so other websites cannot drive your repository.

use crate::git::{validate_rev, Repo};
use crate::{graph, index, meta, store::Store};
use anyhow::anyhow;
use axum::{
    body::Body,
    extract::{Path, Query, Request, State},
    http::{header, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use rust_embed::RustEmbed;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

#[derive(RustEmbed)]
#[folder = "web/dist"]
struct Assets;

#[derive(Clone)]
struct AppState {
    repo: Repo,
    token: Arc<String>,
    /// Revision graphs by commit sha, for fast repeated branch contrasts.
    snapshots: Arc<std::sync::Mutex<HashMap<String, Arc<index::Built>>>>,
    /// Unix seconds of the last request someone made (background polls don't count), for the idle clean.
    used: Arc<std::sync::atomic::AtomicU64>,
}

/// What the UI asks for on its own every few seconds: not a sign anyone is using kula.
const POLLS: &[&str] = &["/api/repo", "/api/meta", "/api/git/status", "/api/index/progress"];

impl AppState {
    fn snapshot(&self, rev: &str) -> anyhow::Result<(String, Arc<index::Built>)> {
        if rev.eq_ignore_ascii_case("worktree") {
            return Ok(("WORKTREE".into(), Arc::new(index::worktree(&self.repo))));
        }
        validate_rev(rev)?;
        let sha = self.repo.run(&["rev-parse", "--verify", &format!("{rev}^{{commit}}")])?.trim().to_string();
        if let Some(b) = self.snapshots.lock().unwrap().get(&sha) {
            return Ok((sha, b.clone()));
        }
        let built = Arc::new(index::snapshot(&self.repo, &sha)?);
        let mut cache = self.snapshots.lock().unwrap();
        if cache.len() >= 8 {
            // Evict one entry, not the whole cache – clearing threw away the
            // hot HEAD snapshot every time a contrast touched a ninth commit.
            let oldest = cache.keys().next().cloned();
            if let Some(k) = oldest {
                cache.remove(&k);
            }
        }
        cache.insert(sha.clone(), built.clone());
        Ok((sha, built))
    }
}

struct ApiErr(anyhow::Error);
impl IntoResponse for ApiErr {
    fn into_response(self) -> Response {
        (StatusCode::BAD_REQUEST, Json(json!({ "error": format!("{:#}", self.0) }))).into_response()
    }
}
impl<E: Into<anyhow::Error>> From<E> for ApiErr {
    fn from(e: E) -> Self {
        ApiErr(e.into())
    }
}
type ApiResult = Result<Json<Value>, ApiErr>;

/// Run blocking repository work off the async executor.
async fn blocking<F>(f: F) -> ApiResult
where
    F: FnOnce() -> anyhow::Result<Value> + Send + 'static,
{
    let v = tokio::task::spawn_blocking(f).await.map_err(|e| anyhow!(e))??;
    Ok(Json(v))
}

fn random_token() -> String {
    let mut buf = [0u8; 16];
    let ok = std::fs::File::open("/dev/urandom").and_then(|mut f| std::io::Read::read_exact(&mut f, &mut buf)).is_ok();
    if !ok {
        use std::hash::{BuildHasher, Hasher};
        for chunk in buf.chunks_mut(8) {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos());
            chunk.copy_from_slice(&h.finish().to_le_bytes()[..chunk.len()]);
        }
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

async fn guard(State(s): State<AppState>, req: Request, next: Next) -> Response {
    let host = req.headers().get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
    let hostname = host.rsplit_once(':').map(|(h, _)| h).unwrap_or(host);
    if !matches!(hostname, "localhost" | "127.0.0.1" | "[::1]") {
        return (StatusCode::FORBIDDEN, "kula only answers on localhost").into_response();
    }
    if req.uri().path().starts_with("/api/") && !POLLS.contains(&req.uri().path()) {
        s.used.store(meta::now() as u64, std::sync::atomic::Ordering::Relaxed);
    }
    if req.uri().path().starts_with("/api/") {
        let tok = req.headers().get("x-kula-token").and_then(|h| h.to_str().ok()).unwrap_or("");
        if tok != s.token.as_str() {
            return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "missing or bad session token" }))).into_response();
        }
    }
    let write = req.method() != axum::http::Method::GET && req.method() != axum::http::Method::HEAD;
    let res = next.run(req).await;
    if write {
        crate::cache::clear();
    }
    res
}

async fn static_file(State(s): State<AppState>, req: Request) -> Response {
    let path = req.uri().path().trim_start_matches('/');
    // Unmatched API paths fall through here: answer as the API would, not with the UI shell.
    if req.uri().path().starts_with("/api/") {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": format!("no such endpoint {}", req.uri().path()) }))).into_response();
    }
    let path = if path.is_empty() { "index.html" } else { path };
    let (file, name) = match Assets::get(path) {
        Some(f) => (f, path.to_string()),
        None => match Assets::get("index.html") {
            Some(f) => (f, "index.html".into()),
            None => return StatusCode::NOT_FOUND.into_response(),
        },
    };
    if name == "index.html" {
        let html =
            String::from_utf8_lossy(&file.data).replace("</head>", &format!("<meta name=\"kula-token\" content=\"{}\"></head>", s.token));
        return Response::builder()
            .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-store")
            .body(Body::from(html))
            .unwrap();
    }
    let mime = mime_guess::from_path(&name).first_or_octet_stream();
    Response::builder()
        .header(header::CONTENT_TYPE, mime.as_ref())
        .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
        .body(Body::from(file.data.into_owned()))
        .unwrap()
}

// ---------------------------------------------------------------- repo & graph

async fn repo_info(State(s): State<AppState>) -> ApiResult {
    blocking(move || {
        let r = &s.repo;
        let st = Store::open(r).ok();
        let indexed = st.as_ref().and_then(|x| x.meta("indexed_head"));
        let head = r.head();
        let fresh = Store::freshness(r);
        let stats: Value = st.as_ref().and_then(|x| x.meta("stats")).and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
        let remotes: Vec<String> = r.run(&["remote"]).unwrap_or_default().lines().map(String::from).collect();
        Ok(json!({ "name": r.name(), "root": r.root, "branch": r.branch(), "head": head, "indexed_head": indexed,
                   "index": fresh, "stats": stats, "user": r.user(), "remotes": remotes, "version": env!("CARGO_PKG_VERSION") }))
    })
    .await
}

async fn reindex(State(s): State<AppState>) -> ApiResult {
    blocking(move || Ok(json!(index::run(&s.repo, true)?))).await
}

/// Before editing a symbol: dependents, direct callers, tests that reach it, files that change with it, advice.
async fn agent_pre_edit(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult {
    blocking(move || {
        let st = Store::open(&s.repo)?;
        Ok(json!(crate::agent::pre_edit(&s.repo, &st, &id)?))
    })
    .await
}

/// After editing: the working tree's graph against HEAD – callers left dangling, callers to re-read.
async fn agent_verify(State(s): State<AppState>) -> ApiResult {
    blocking(move || Ok(json!(crate::agent::verify_edit(&s.repo, None)?))).await
}

/// Where the stored index build is, for the loader's progress bar. Cheap: no store access.
async fn index_progress() -> Json<Value> {
    Json(index::PROGRESS.json())
}

async fn graph_data(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let root = s.repo.root.clone();
        let level = q.get("level").map(String::as_str).unwrap_or("symbol").to_string();
        let limit = q.get("limit").and_then(|l| l.parse().ok()).unwrap_or(4000);
        // P1: the exported graph only changes when the store or HEAD does –
        // cache it per (level, limit) instead of re-exporting every poll.
        crate::cache::cached(&format!("graph:{level}:{limit}"), &root, move || {
            let st = Store::open(&s.repo)?;
            let mut out = json!(graph::export(&st, &level, limit)?);
            out["churn"] = json!(graph::churn(&s.repo, 90));
            Ok(out)
        })
    })
    .await
}

async fn search(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let st = Store::open(&s.repo)?;
        Ok(json!(st.search(q.get("q").map(String::as_str).unwrap_or(""), 30)?))
    })
    .await
}

/// What is near a file: the file, the symbols it defines (in source order) and
/// its sibling files – the autofill for notes and memories written beside code.
async fn near(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let st = Store::open(&s.repo)?;
        let path = q.get("path").cloned().unwrap_or_default();
        let dir = path.rsplit_once('/').map(|x| x.0).unwrap_or("").to_string();
        let file = st.nodes_where("kind = 'file' AND path = ?1", rusqlite::params![path])?;
        let symbols =
            st.nodes_where("kind NOT IN ('file','package') AND path = ?1 ORDER BY start_line LIMIT 40", rusqlite::params![path])?;
        let like = if dir.is_empty() { "%".to_string() } else { format!("{dir}/%") };
        let siblings: Vec<_> = st
            .nodes_where("kind = 'file' AND path LIKE ?1 AND path != ?2 ORDER BY path LIMIT 60", rusqlite::params![like, path])?
            .into_iter()
            .filter(|n| n.path[if dir.is_empty() { 0 } else { dir.len() + 1 }..].find('/').is_none())
            .take(12)
            .collect();
        Ok(json!({ "file": file.first(), "symbols": symbols, "siblings": siblings }))
    })
    .await
}

async fn symbol(State(s): State<AppState>, Path(id): Path<i64>) -> ApiResult {
    blocking(move || {
        let st = Store::open(&s.repo)?;
        let c = graph::context(&s.repo, &st, id)?;
        let notes: Vec<_> = meta::load(&s.repo)?
            .notes
            .into_iter()
            .filter(|n| {
                n.target == format!("symbol:{}:{}", c.node.path, c.node.name)
                    || n.target == format!("symbol:{}", c.node.name)
                    || n.target == format!("file:{}", c.node.path)
            })
            .collect();
        let guard = crate::guard::Guards::load(&s.repo)?.node(&c.node);
        let memories = crate::memory::recall(&s.repo, &st, Some(&id.to_string()), None, 12).unwrap_or_default();
        let notes: Vec<_> = notes.into_iter().filter(|n| n.kind.is_empty()).collect();
        let mut v = json!(c);
        v["notes"] = json!(notes);
        v["guard"] = json!(guard);
        v["memories"] = json!(memories);
        Ok(v)
    })
    .await
}

async fn impact(State(s): State<AppState>, Path(id): Path<i64>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let st = Store::open(&s.repo)?;
        let up = q.get("dir").map(|d| d != "down").unwrap_or(true);
        let depth = q.get("depth").and_then(|d| d.parse().ok()).unwrap_or(3);
        Ok(json!(graph::impact(&st, id, up, depth)?))
    })
    .await
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct IsolateReq {
    select: Vec<String>,
    hops: Option<usize>,
    name: String,
    about: String,
}

/// POST /api/isolate {select, hops} – a slice of the graph and its boundary.
async fn isolate(State(s): State<AppState>, Json(a): Json<IsolateReq>) -> ApiResult {
    blocking(move || Ok(json!(crate::isolate::isolate(&s.repo, &Store::open(&s.repo)?, &a.select, a.hops.unwrap_or(1))?))).await
}

async fn scopes(State(s): State<AppState>) -> ApiResult {
    blocking(move || Ok(json!(crate::config::Config::load(&s.repo.root)?.scopes))).await
}

/// POST /api/scopes/{save|forget} – named scopes in kula.toml.
async fn scopes_action(State(s): State<AppState>, Path(action): Path<String>, Json(a): Json<IsolateReq>) -> ApiResult {
    blocking(move || {
        Ok(match action.as_str() {
            "save" => {
                let (sc, _) = crate::isolate::save(&s.repo, &Store::open(&s.repo)?, &a.name, &a.about, &a.select, a.hops.unwrap_or(1))?;
                json!(sc)
            }
            "forget" => json!({ "removed": crate::isolate::remove(&s.repo, &a.name)? }),
            _ => return Err(anyhow!("unknown scopes action {action}")),
        })
    })
    .await
}

async fn flows(State(s): State<AppState>) -> ApiResult {
    blocking(move || Ok(json!(graph::flows(&Store::open(&s.repo)?, 25)?))).await
}

async fn flowmap(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    let limit = q.get("limit").and_then(|l| l.parse().ok()).unwrap_or(60usize).min(400);
    blocking(move || Ok(json!(graph::flowmap(&Store::open(&s.repo)?, limit)?))).await
}

/// N1: params, locals and fields for symbols by id. Query: `ids=1113,1114`
/// (comma separated, at most 200). Classes give fields, functions give
/// params and locals with the lines each local is used on.
async fn map_inner(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    let ids: Vec<i64> = q
        .get("ids")
        .map(|v| v.split(',').filter_map(|x| x.trim().parse().ok()).collect())
        .unwrap_or_default();
    blocking(move || Ok(json!(graph::inner::inner(&Store::open(&s.repo)?, &ids)?))).await
}

/// B3: why a seat may or may not touch a file or symbol – the rule chain
/// repo → team → seat, highest wins. Query: `target` (path, `path:name`, or
/// bare symbol name), optional `seat` (seat name or agent id).
async fn fence_explain(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    let target = q.get("target").cloned().unwrap_or_default();
    let seat = q.get("seat").cloned().filter(|x| !x.is_empty());
    blocking(move || {
        Ok(json!(crate::guard::explain(&s.repo, &target, seat.as_deref()).ok_or_else(|| anyhow!("no fence explanation for {target}"))?))
    })
    .await
}

/// B4: every seat as a pure function of the config – merged spec, rendered
/// folder (or `drift`), lint verdicts. Same data the MCP tool `kula_seats`
/// returns. `?render=0` skips re-rendering folders.
async fn seats(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let cfg = crate::config::Config::load(&s.repo.root)?;
        let specs = crate::config::merge_config(&cfg);
        let lint = crate::launch::lint(&s.repo.root, &cfg);
        let mut rows = vec![];
        for spec in &specs {
            let (hash, path, drift) = if q.get("render").map(|v| v == "0").unwrap_or(false) {
                (String::new(), String::new(), false)
            } else {
                match crate::agent_config::render_seat(&s.repo.root, spec) {
                    Ok(d) => (d.hash, d.path, false),
                    Err(_) => (String::new(), String::new(), true),
                }
            };
            let errs: Vec<&crate::launch::LintError> = lint.iter().filter(|e| e.seat == spec.id()).collect();
            rows.push(json!({
                "seat": spec.id(), "team": spec.team, "key": spec.key, "agent": spec.agent,
                "model": spec.model, "workflow": spec.workflow, "budget": spec.budget,
                "max_parallel": spec.max_parallel, "hash": hash, "dir": path, "drift": drift,
                "lint": errs.iter().map(|e| json!({ "field": e.field, "problem": e.problem })).collect::<Vec<_>>(),
                "ok": errs.is_empty(),
            }));
        }
        let mut drifts = vec![];
        if !q.get("render").map(|v| v == "0").unwrap_or(false) {
            drifts = crate::agent_config::drift(&s.repo.root, &specs)?
                .into_iter()
                .filter(|d| d.drifted)
                .map(|d| json!({ "seat": d.seat, "disk_hash": d.disk_hash, "fresh_hash": d.fresh_hash }))
                .collect::<Vec<_>>();
        }
        Ok(json!({ "seats": rows, "drift": drifts }))
    })
    .await
}

/// H.6: the run ledger, read back.
fn find_run(repo: &Repo, id: &str) -> anyhow::Result<crate::launch::Run> {
    crate::launch::list(repo).into_iter().find(|r| r.id == id).ok_or_else(|| anyhow!("no run {id}"))
}

/// The flow map for grouping changes, when the repo has an index.
fn run_map(repo: &Repo) -> Option<graph::FlowMap> {
    Store::open(repo).ok().and_then(|st| graph::flowmap(&st, 200).ok())
}

async fn runs_list(State(s): State<AppState>) -> ApiResult {
    blocking(move || {
        let runs = crate::launch::list(&s.repo);
        let list: Vec<_> = runs.iter().map(crate::runs::summary).collect();
        let done: Vec<String> = runs.iter().map(|r| r.id.clone()).collect();
        let ev = crate::events::read(&s.repo.kula_dir(), 0, 2000);
        let mut current = crate::runs::current(&ev, &done, crate::events::now_ms());
        current.extend(crate::runs::running(&runs));
        Ok(json!({ "runs": list, "current": current, "trends": crate::runs::trends(&runs), "weights": crate::launch::WEIGHTS }))
    })
    .await
}

async fn run_detail(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult {
    blocking(move || {
        let r = find_run(&s.repo, &id)?;
        let map = run_map(&s.repo);
        let changelog = crate::runs::changelog(std::slice::from_ref(&r), map.as_ref(), 0);
        Ok(json!({ "synopsis": crate::runs::synopsis(&r), "changelog": changelog, "run": r }))
    })
    .await
}

async fn run_synopsis(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult {
    blocking(move || Ok(json!(crate::runs::synopsis(&find_run(&s.repo, &id)?)))).await
}

/// B5: a run's scoped activity log. `?poll=1&since=` answers once as JSON
/// (the poll fallback, same pattern as `/api/agents/events`); otherwise it is
/// a server sent stream that first replays the run's JSONL from `from` and
/// then tails it. `?seat=` narrows to one seat. Same data `kula_events` reads.
#[derive(serde::Deserialize)]
struct RunEventsQ {
    seat: Option<String>,
    from: Option<u64>,
    since: Option<u64>,
    poll: Option<u8>,
    limit: Option<usize>,
}

async fn run_events(State(s): State<AppState>, Path(id): Path<String>, Query(q): Query<RunEventsQ>) -> Response {
    use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
    let dir = s.repo.kula_dir();
    let run = id;
    let limit = q.limit.unwrap_or(500).min(5000);
    if q.poll == Some(1) {
        let since = q.since.or(q.from).unwrap_or(0);
        let ev = tokio::task::spawn_blocking(move || run_events_blocking(&dir, &run, q.seat.as_deref(), since, limit))
            .await
            .unwrap_or_else(|e| json!({ "error": e.to_string() }));
        return Json(ev).into_response();
    }
    // SSE: start from `from` (first seq wanted, 0 = all), then tail the file.
    let seat = q.seat.unwrap_or_default();
    let from = q.from.unwrap_or(0);
    type St = (std::path::PathBuf, String, String, u64, u64, bool);
    let start: St = (dir, run, seat, from, u64::MAX, true);
    let stream = futures_util::stream::unfold(start, |(dir, run, seat, mut from, mut len, mut first)| async move {
        loop {
            let (got, now) = tokio::task::spawn_blocking({
                let dir = dir.clone();
                let run = run.clone();
                let seat = seat.clone();
                move || {
                    if seat.is_empty() {
                        crate::events::read_after(&dir, &run, if len == u64::MAX { 0 } else { len })
                    } else {
                        match crate::events::replay(&dir, &run, &seat, from, 500) {
                            Ok(v) => (v, std::fs::metadata(crate::events::RunLog::path(&dir, &run)).map(|m| m.len()).unwrap_or(0)),
                            Err(_) => (vec![], 0),
                        }
                    }
                }
            })
            .await
            .unwrap_or((vec![], 0));
            if now == len && got.is_empty() {
                if !first {
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                }
                first = false;
                continue;
            }
            first = false;
            len = now;
            let mut next = from;
            let mut out: Vec<SseEvent> = vec![];
            for e in got {
                if !seat.is_empty() && e.seat != seat {
                    continue;
                }
                next = next.max(e.seq + 1);
                out.push(SseEvent::default().id(format!("{}-{}", e.seat, e.seq)).event("kula").json_data(&e).unwrap_or_default());
            }
            from = next;
            if out.is_empty() {
                continue;
            }
            let mut iter = out.into_iter();
            let head = (iter.next().unwrap_or_default(), (dir, run, seat, from, len, first));
            let _ = iter; // one event per poll tick keeps the loop simple
            return Some((Ok::<_, std::convert::Infallible>(head.0), head.1));
        }
    });
    Sse::new(stream).keep_alive(KeepAlive::new().interval(std::time::Duration::from_secs(15))).into_response()
}

/// The poll fallback body, shared with the MCP tool `kula_events`: replay a
/// seat when one is named, else every seat's events in file order. A run that
/// has ended gets its log compacted into the ledger on `refs/kula/runs` here
/// – lazily, and idempotent (the marker makes a repeat a no-op).
pub(crate) fn run_events_blocking(dir: &std::path::Path, run: &str, seat: Option<&str>, since: u64, limit: usize) -> serde_json::Value {
    if let Ok(s) = std::fs::read_to_string(std::path::Path::new(dir).join("runs").join(format!("{run}.json"))) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&s) {
            if v.get("state").and_then(|x| x.as_str()).map(|x| x != "running").unwrap_or(false) {
                if let Ok(repo) = crate::Repo::discover(dir.parent().unwrap_or(dir)) {
                    let _ = crate::events::compaction(&repo, dir, run);
                }
            }
        }
    }
    let events = match seat.filter(|s| !s.is_empty()) {
        Some(seat) => crate::events::replay(dir, run, seat, since, limit).unwrap_or_default(),
        None => crate::events::read_after(dir, run, 0).0.into_iter().filter(|e| e.seq >= since).collect(),
    };
    let events = if events.len() > limit { events[events.len() - limit..].to_vec() } else { events };
    json!({ "run": run, "events": events, "now": crate::events::now_ms() })
}

// B7: agent attribution – per-line provenance and the flow changelog.
async fn blame_agents(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    let path = q.get("path").cloned().unwrap_or_default();
    if path.is_empty() {
        return Err(anyhow::anyhow!("blame needs a path (?path=repo-relative file)").into());
    }
    blocking(move || {
        let lines = crate::attribution::blame_agents(&s.repo, &path)?;
        Ok(json!({ "path": path, "lines": lines }))
    })
    .await
}

async fn run_changelog(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult {
    blocking(move || {
        let changes = crate::attribution::changelog(&s.repo, &id)?;
        Ok(json!({ "run": id, "changes": changes }))
    })
    .await
}

async fn runs_changelog(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let since = q.get("since").and_then(|v| v.parse().ok()).unwrap_or(0u64);
        let runs = crate::launch::list(&s.repo);
        Ok(json!({ "since": since, "sections": crate::runs::changelog(&runs, run_map(&s.repo).as_ref(), since) }))
    })
    .await
}

/// POST /api/deploy – plan a team's run and start it; the run shows in Live and Runs.
async fn deploy(State(s): State<AppState>, Json(o): Json<crate::orch::deploy::DeployOpts>) -> ApiResult {
    blocking(move || {
        let (plan, path) = crate::orch::deploy::make(&s.repo, &o)?;
        let mut child = crate::orch::deploy::start(&s.repo, &plan, &path, "manual")?;
        std::thread::spawn(move || child.wait());
        Ok(json!({ "plan": plan.id, "slices": plan.slices.len(), "path": path.strip_prefix(&s.repo.root).unwrap_or(&path) }))
    })
    .await
}

/// GET /api/schedules – each `[[schedule]]` with when it is next due and whether it is paused.
async fn schedules(State(s): State<AppState>) -> ApiResult {
    blocking(move || {
        let cfg = crate::config::Config::load(&s.repo.root)?;
        Ok(json!({ "schedules": crate::orch::schedule::list(&s.repo, &cfg) }))
    })
    .await
}

#[derive(Deserialize)]
struct PauseBody {
    paused: bool,
}

/// POST /api/schedules/{key}/pause – `{paused}` pauses or resumes it.
async fn schedule_pause(State(s): State<AppState>, Path(key): Path<String>, Json(b): Json<PauseBody>) -> ApiResult {
    blocking(move || {
        crate::orch::schedule::set_paused(&s.repo, &key, b.paused)?;
        Ok(json!({ "ok": true }))
    })
    .await
}

async fn file(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let p = q.get("path").cloned().unwrap_or_default();
        if p.contains("..") || p.starts_with('/') {
            return Err(anyhow!("path must be relative to the repository root, got {p}"));
        }
        let content = std::fs::read_to_string(s.repo.root.join(&p)).map_err(|e| anyhow!("cannot read {p}: {e}"))?;
        Ok(json!({ "path": p, "content": content }))
    })
    .await
}

async fn compare(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let base = q.get("base").cloned().ok_or_else(|| anyhow!("base required"))?;
        let head = q.get("head").cloned().unwrap_or_else(|| s.repo.branch());
        let st = Store::open(&s.repo).ok();
        Ok(json!(graph::compare(&s.repo, st.as_ref(), &base, &head)?))
    })
    .await
}

async fn graph_diff(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let base = q.get("base").cloned().ok_or_else(|| anyhow!("base required"))?;
        let head = q.get("head").cloned().unwrap_or_else(|| s.repo.branch());
        let focus = q.get("focus").map(|f| f == "changed");
        let (_, b) = s.snapshot(&base)?;
        let (_, h) = s.snapshot(&head)?;
        Ok(json!(graph::graph_diff(&b, &h, &base, &head, focus)))
    })
    .await
}

async fn history(State(s): State<AppState>, Path(id): Path<i64>) -> ApiResult {
    blocking(move || {
        let st = Store::open(&s.repo)?;
        let n = st.node(id)?.ok_or_else(|| anyhow!("no node {id}"))?;
        Ok(json!(graph::symbol_history(&s.repo, &n)?))
    })
    .await
}

/// Everything that needs a human's attention, in one payload.
async fn overview(State(s): State<AppState>) -> ApiResult {
    // P1: branches, proposals (each a graph::compare), hotspots and log are
    // pure functions of git + store state – rebuild only when that moves.
    let root = s.repo.root.clone();
    blocking(move || {
        let mut out = crate::cache::cached("overview", &root, || {
        let r = &s.repo;
        let st = Store::open(r).ok();
        let branches = r.branches().unwrap_or_default();
        let default = ["main", "master", "trunk", "develop"]
            .iter()
            .find(|d| branches.iter().any(|b| !b.remote && b.name == **d))
            .map(|d| d.to_string())
            .unwrap_or_else(|| r.branch());
        let counts = r.ahead_behind_all(&default);
        let mut local: Vec<Value> = branches
            .iter()
            .filter(|b| !b.remote)
            .map(|b| {
                let (ahead, behind) = counts.get(&b.name).copied().unwrap_or((0, 0));
                json!({ "name": b.name, "current": b.current, "time": b.time, "subject": b.subject, "ahead": ahead, "behind": behind, "upstream": b.upstream, "track": b.track })
            })
            .collect();
        local.sort_by_key(|b| -b["time"].as_i64().unwrap_or(0));
        let m = meta::load(r)?;
        let proposals: Vec<Value> = m
            .proposals
            .iter()
            .filter(|p| p.status == "open")
            .take(10)
            .map(|p| match graph::compare(r, st.as_ref(), &p.base, &p.head) {
                Ok(c) => json!({ "proposal": p, "risk": c.risk, "touched": c.touched, "affected": c.affected.len(), "ahead": c.ahead, "behind": c.behind, "files": c.files.len() }),
                Err(_) => json!({ "proposal": p, "risk": "unknown" }),
            })
            .collect();
        let mut issues: Vec<_> = m.issues.iter().filter(|i| i.status == "open").cloned().collect();
        issues.sort_by_key(|i| std::cmp::Reverse(i.created));
        let hot = match &st {
            Some(st) => graph::hotspots(r, st, 90, 8)?,
            None => vec![],
        };
        Ok(json!({
            "default_branch": default,
            "branches": local,
            "proposals": proposals,
            "issues": issues.into_iter().take(8).collect::<Vec<_>>(),
            "issues_open": m.issues.iter().filter(|i| i.status == "open").count(),
            "notes": m.notes.len(),
            "hotspots": hot,
            "recent": r.log(8, Some("HEAD")).unwrap_or_default(),
        }))
        })?;
        // Uncommitted edits move no watched file, so the count is never cached.
        out["changes"] = json!(s.repo.status().map(|f| f.len()).unwrap_or(0));
        Ok(out)
    })
    .await
}

// ---------------------------------------------------------------- git

async fn git_status(State(s): State<AppState>) -> ApiResult {
    blocking(move || Ok(json!({ "branch": s.repo.branch(), "files": s.repo.status()?, "state": op_state(&s.repo) }))).await
}

/// The operation in progress, if any: merge, rebase, cherry_pick or revert.
fn op_state(r: &crate::git::Repo) -> Option<&'static str> {
    let path = |p: &str| r.run(&["rev-parse", "--git-path", p]).ok().map(|o| r.root.join(o.trim()));
    let has = |p: &str| path(p).is_some_and(|p| p.exists());
    if has("rebase-merge") || has("rebase-apply") {
        Some("rebase")
    } else if has("MERGE_HEAD") {
        Some("merge")
    } else if has("CHERRY_PICK_HEAD") {
        Some("cherry_pick")
    } else if has("REVERT_HEAD") {
        Some("revert")
    } else {
        None
    }
}

/// A stash index from the UI: digits only, so it can never name another ref.
fn stash_ref(n: Option<&String>) -> anyhow::Result<String> {
    let n = n.ok_or_else(|| anyhow!("stash index required"))?;
    if n.is_empty() || !n.chars().all(|c| c.is_ascii_digit()) {
        return Err(anyhow!("bad stash index {n}"));
    }
    Ok(format!("stash@{{{n}}}"))
}

async fn git_log(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let limit = q.get("limit").and_then(|l| l.parse().ok()).unwrap_or(300);
        let rev = q.get("rev").cloned();
        if let Some(r) = &rev {
            validate_rev(r)?;
        }
        Ok(json!(s.repo.log(limit, rev.as_deref())?))
    })
    .await
}

async fn git_branches(State(s): State<AppState>) -> ApiResult {
    blocking(move || {
        let tags: Vec<String> = s.repo.run(&["tag", "--sort=-creatordate"]).unwrap_or_default().lines().map(String::from).collect();
        let stashes: Vec<String> = s.repo.run(&["stash", "list"]).unwrap_or_default().lines().map(String::from).collect();
        Ok(json!({ "branches": s.repo.branches()?, "tags": tags, "stashes": stashes }))
    })
    .await
}

async fn git_diff(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let staged = q.get("staged").map(|v| v == "1" || v == "true").unwrap_or(false);
        Ok(json!({ "diff": s.repo.diff(q.get("path").map(String::as_str), staged)? }))
    })
    .await
}

async fn git_show(State(s): State<AppState>, Path(sha): Path<String>) -> ApiResult {
    blocking(move || Ok(json!({ "show": s.repo.show(&sha)? }))).await
}

#[derive(Deserialize, Default)]
struct GitAction {
    #[serde(default)]
    paths: Vec<String>,
    message: Option<String>,
    #[serde(default)]
    amend: bool,
    name: Option<String>,
    from: Option<String>,
    #[serde(default)]
    force: bool,
    args: Option<Vec<String>>,
}

async fn git_action(State(s): State<AppState>, Path(action): Path<String>, Json(a): Json<GitAction>) -> ApiResult {
    blocking(move || {
        let r = &s.repo;
        // Q1: the UI polls status every 5 s, and `git status` refreshes the
        // index under a lock; when a write races that refresh, git fails with
        // an index.lock error. It is transient – retry before giving up.
        let run = |args: &[String]| -> anyhow::Result<String> {
            let mut res = r.run(args);
            for _ in 0..4 {
                let transient = matches!(&res, Err(e) if e.to_string().contains("index.lock"));
                if !transient {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(150));
                res = r.run(args);
            }
            res
        };
        for p in &a.paths {
            if p.starts_with('-') {
                return Err(anyhow!("bad path {p}"));
            }
        }
        let with_paths = |base: &[&str]| -> Vec<String> {
            let mut v: Vec<String> = base.iter().map(|x| x.to_string()).collect();
            v.push("--".into());
            v.extend(a.paths.iter().cloned());
            v
        };
        let name = || -> anyhow::Result<String> {
            let n = a.name.clone().ok_or_else(|| anyhow!("name required"))?;
            validate_rev(&n)?;
            Ok(n)
        };
        let out = match action.as_str() {
            "stage" => run(&if a.paths.is_empty() { vec!["add".to_string(), "-A".into()] } else { with_paths(&["add"]) })?,
            "unstage" => r
                .run(&if a.paths.is_empty() { vec!["reset".to_string(), "-q".into()] } else { with_paths(&["reset", "-q", "HEAD"]) })
                .or_else(|_| r.run(&with_paths(&["rm", "--cached", "-q"])))?,
            "discard" => {
                let tracked = r.run(&with_paths(&["checkout"])).map(|_| ());
                // Untracked files: remove them explicitly.
                if tracked.is_err() {
                    r.run(&with_paths(&["clean", "-f"]))?;
                }
                String::new()
            }
            "commit" => {
                let msg = a.message.clone().filter(|m| !m.trim().is_empty()).ok_or_else(|| anyhow!("commit message required"))?;
                let mut args = vec!["commit".to_string(), "-m".into(), msg.clone()];
                if a.amend {
                    args.push("--amend".into());
                }
                run(&args)?
            }
            "checkout" => r.run(&["switch", &name()?])?,
            "branch" => {
                let n = name()?;
                match &a.from {
                    Some(f) => {
                        validate_rev(f)?;
                        r.run(&["branch", &n, f])?
                    }
                    None => r.run(&["branch", &n])?,
                }
            }
            "branch_delete" => r.run(&["branch", if a.force { "-D" } else { "-d" }, &name()?])?,
            "merge" => r.run(&["merge", "--no-edit", &name()?])?,
            "rebase" => r.run(&["rebase", &name()?])?,
            "cherry_pick" => r.run(&["cherry-pick", &name()?])?,
            "revert" => r.run(&["revert", "--no-edit", &name()?])?,
            "tag" => match &a.from {
                Some(f) => {
                    validate_rev(f)?;
                    r.run(&["tag", &name()?, f])?
                }
                None => r.run(&["tag", &name()?])?,
            },
            "fetch" => r.run(&["fetch", "--all", "--prune"])?,
            "pull" => r.run(&["pull", "--ff-only"])?,
            "push" => r.run(&["push", "-u", "origin", "HEAD"])?,
            "stash" => r.run(&["stash", "push", "-u"])?,
            "stash_pop" => match &a.name {
                Some(_) => r.run(&["stash", "pop", &stash_ref(a.name.as_ref())?])?,
                None => r.run(&["stash", "pop"])?,
            },
            "stash_apply" => r.run(&["stash", "apply", &stash_ref(a.name.as_ref())?])?,
            "stash_drop" => r.run(&["stash", "drop", &stash_ref(a.name.as_ref())?])?,
            "stash_show" => r
                .run(&["stash", "show", "-p", "--include-untracked", &stash_ref(a.name.as_ref())?])
                .or_else(|_| r.run(&["stash", "show", "-p", &stash_ref(a.name.as_ref())?]))?,
            "stash_message" => match a.message.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
                Some(m) => r.run(&["stash", "push", "-u", "-m", m])?,
                None => r.run(&["stash", "push", "-u"])?,
            },
            "abort" | "continue" => {
                let op = op_state(r).ok_or_else(|| anyhow!("no merge, rebase, cherry-pick or revert in progress"))?;
                let cmd = op.replace('_', "-");
                let flag = format!("--{action}");
                if action == "continue" && op != "rebase" {
                    r.run(&["-c", "core.editor=true", cmd.as_str(), flag.as_str()])?
                } else if action == "continue" {
                    r.run(&["-c", "core.editor=true", "rebase", "--continue"])?
                } else {
                    r.run(&[cmd.as_str(), flag.as_str()])?
                }
            }
            "resolve" => {
                // Take one side for whole files: name is "ours" or "theirs".
                let side = a.name.clone().unwrap_or_default();
                if side != "ours" && side != "theirs" {
                    return Err(anyhow!("side must be ours or theirs"));
                }
                if a.paths.is_empty() {
                    return Err(anyhow!("paths required"));
                }
                r.run(&with_paths(&["checkout", &format!("--{side}")]))?;
                r.run(&with_paths(&["add"]))?
            }
            "exec" => {
                let args = a.args.clone().unwrap_or_default();
                if args.is_empty() {
                    return Err(anyhow!("args required"));
                }
                return Ok(json!(r.exec(&args)?));
            }
            "kula" => {
                let args = a.args.clone().unwrap_or_default();
                if args.is_empty() {
                    return Err(anyhow!("args required"));
                }
                return Ok(json!(r.exec_kula(&args)?));
            }
            other => return Err(anyhow!("unknown action {other}")),
        };
        Ok(json!({ "ok": true, "output": out }))
    })
    .await
}

// ---------------------------------------------------------------- agents

/// Everything agents are told and allowed: guard rules and the files they fence,
/// the task, memories (stale first), and whether MCP and the hook are wired up.
#[derive(Deserialize)]
struct EventsQ {
    since: Option<u64>,
    /// `1`: answer once as JSON (the five second poll fallback).
    poll: Option<u8>,
}

/// The team's event log (P3.17): a server sent stream that first replays what
/// came after `since` (or `Last-Event-ID`), then tails `.kula/events.jsonl`
/// four times a second. `?poll=1` answers once as JSON instead.
async fn agents_events(State(s): State<AppState>, Query(q): Query<EventsQ>, headers: axum::http::HeaderMap) -> Response {
    use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
    let dir = s.repo.kula_dir();
    let last = headers.get("last-event-id").and_then(|h| h.to_str().ok()).and_then(|v| v.parse().ok());
    let since = q.since.or(last).unwrap_or(0);
    if q.poll == Some(1) {
        let d = dir.clone();
        let ev = tokio::task::spawn_blocking(move || crate::events::read(&d, since, 500)).await.unwrap_or_default();
        return Json(json!({ "events": ev, "now": crate::events::now_ms() })).into_response();
    }
    type St = (std::path::PathBuf, u64, u64, std::collections::VecDeque<crate::events::Event>, bool);
    let start: St = (dir, since, u64::MAX, Default::default(), true);
    let stream = futures_util::stream::unfold(start, |(dir, mut since, mut len, mut q, mut first)| async move {
        loop {
            if let Some(e) = q.pop_front() {
                let ev = SseEvent::default().id(e.seq.to_string()).event("kula").json_data(&e).unwrap_or_default();
                return Some((Ok::<_, std::convert::Infallible>(ev), (dir, since, len, q, first)));
            }
            if !first {
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            }
            first = false;
            let now = std::fs::metadata(crate::events::log_path(&dir)).map(|m| m.len()).unwrap_or(0);
            if now == len {
                continue;
            }
            if now < len && len != u64::MAX {
                since = 0; // the log was cut back: its lines renumbered
            }
            len = now;
            let d = dir.clone();
            let got = tokio::task::spawn_blocking(move || crate::events::read(&d, since, 500)).await.unwrap_or_default();
            if let Some(e) = got.last() {
                since = e.seq;
            }
            q.extend(got);
        }
    });
    Sse::new(stream).keep_alive(KeepAlive::new().interval(std::time::Duration::from_secs(15))).into_response()
}

/// T7: the usage detail of a run (and optionally one seat), read from the
/// run's usage ledger.
async fn usage_get(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    let dir = s.repo.kula_dir();
    let run = q.get("run").cloned().unwrap_or_default();
    let seat = q.get("seat").cloned().unwrap_or_default();
    blocking(move || Ok(json!(crate::runs::usage_detail(&dir, &run, &seat)))).await
}

/// T7: the same usage detail as a server sent stream – one event whenever the
/// run's ledger grows (polled four times a second), then an empty keep.
async fn usage_live(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> Response {
    use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
    let dir = s.repo.kula_dir();
    let run = q.get("run").cloned().unwrap_or_default();
    let seat = q.get("seat").cloned().unwrap_or_default();
    type St = (std::path::PathBuf, String, String, u64, bool);
    let start: St = (dir, run, seat, u64::MAX, true);
    let stream = futures_util::stream::unfold(start, |(dir, run, seat, mut len, mut first)| async move {
        loop {
            if !first {
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            }
            first = false;
            let now = std::fs::metadata(crate::usage::ledger_path(&dir, &run)).map(|m| m.len()).unwrap_or(0);
            if now == len {
                continue;
            }
            len = now;
            let d = dir.clone();
            let run2 = run.clone();
            let seat2 = seat.clone();
            let detail = tokio::task::spawn_blocking(move || crate::runs::usage_detail(&d, &run2, &seat2)).await;
            if let Ok(detail) = detail {
                let ev = SseEvent::default().event("usage").json_data(&detail).unwrap_or_default();
                return Some((Ok::<_, std::convert::Infallible>(ev), (dir, run, seat, len, first)));
            }
        }
    });
    Sse::new(stream).keep_alive(KeepAlive::new().interval(std::time::Duration::from_secs(15))).into_response()
}

async fn agents_info(State(s): State<AppState>) -> ApiResult {
    // P1: mtime-keyed cache – skills, research json, kula.toml, connections and
    // memories are only rescanned when one of the files behind them moves.
    // Every agents_action writes to watched paths, so the key moves itself.
    blocking(move || {
        let root = s.repo.root.clone();
        crate::cache::cached("agents", &root, move || {
        let r = &s.repo;
        let cfg = crate::config::Config::load(&r.root)?;
        let g = crate::guard::Guards::load(r)?;
        let st = Store::open(r).ok();
        let rules: Vec<Value> = g
            .rules()
            .into_iter()
            .map(|(rule, level)| json!({ "level": level, "paths": rule.paths, "symbols": rule.symbols, "reason": rule.reason }))
            .collect();
        let (files, levels) = match &st {
            Some(st) => {
                let files = crate::guard::guarded_files(r, st)?;
                let mut levels = serde_json::Map::new();
                for n in st.nodes_where("kind != 'package'", [])? {
                    let v = g.node(&n);
                    if v.level != crate::guard::Level::Open {
                        levels.insert(n.id.to_string(), json!(v.level));
                    }
                }
                (files, levels)
            }
            None => (vec![], Default::default()),
        };
        let memories = match &st {
            Some(st) => crate::memory::recall(r, st, None, None, 500)?,
            None => vec![],
        };
        let read = |p: &str| std::fs::read_to_string(r.root.join(p)).unwrap_or_default();
        let ci = [".github/workflows/kula.yml", ".kula-ci.yml"].into_iter().find(|p| r.root.join(p).exists());
        Ok(json!({
            "rules": rules,
            "task": g.task(),
            "files": files.iter().map(|(p, v)| json!({ "path": p, "verdict": v })).collect::<Vec<_>>(),
            "levels": levels,
            "memories": memories,
            "secrets_hidden": cfg.agents.hide_secrets,
            "memory_enabled": cfg.agents.memory,
            "default_agent": cfg.agents.default,
            "mcp_registered": read(".mcp.json").contains("\"kula\""),
            "hook_installed": read(".claude/settings.json").contains("kula guard hook"),
            "kula_toml": crate::config::Config::exists(&r.root),
            "workflows": crate::workflow::all(&cfg),
            "workflow": g.workflow(),
            "workflow_rules": g.workflow_rules().into_iter().map(|(rule, level)| json!({ "level": level, "paths": rule.paths, "symbols": rule.symbols, "reason": rule.reason })).collect::<Vec<_>>(),
            "raw_rules": cfg.guards,
            "docs_list": cfg.agents.docs,
            "connections": crate::agents::connections(&r.root),
            "docs": crate::agents::docs(r)?,
            "suggestions": crate::agents::suggestions(r),
            "guard_warnings": g.warnings(st.as_ref()),
            "seat_overlaps": st.as_ref().map(|s| crate::guard::team_overlaps(&cfg, s)).unwrap_or_default(),
            "layout": meta::load(r).map(|m| m.layout).unwrap_or_default(),
            "teams": cfg.teams,
            "team": crate::guard::team(r),
            "research": crate::research::list(r),
            "research_scope": research_scope(r, &cfg),
            "skills": crate::skills::list(&r.root),
            "skill_strays": crate::skills::strays(&r.root),
            "stack": stack(&r.root),
            "git_hooks": crate::project::hooks_status(r).unwrap_or_default(),
            "ci": ci,
        }))
        })
    })
    .await
}

/// What the repository is built with, so templates can offer commands that run here.
fn stack(root: &std::path::Path) -> Vec<&'static str> {
    [
        ("Cargo.toml", "rust"),
        ("package.json", "node"),
        ("pyproject.toml", "python"),
        ("requirements.txt", "python"),
        ("go.mod", "go"),
        ("Makefile", "make"),
    ]
    .into_iter()
    .filter(|(f, _)| root.join(f).exists())
    .map(|(_, s)| s)
    .fold(vec![], |mut v, s| {
        if !v.contains(&s) {
            v.push(s);
        }
        v
    })
}

/// For each research loop: the files its agents may change (the rest is fenced).
fn research_scope(r: &Repo, cfg: &crate::config::Config) -> Value {
    let files: Vec<String> =
        r.run(&["ls-files", "-z"]).unwrap_or_default().split('\0').filter(|p| !p.is_empty()).map(String::from).collect();
    let mut out = serde_json::Map::new();
    for w in crate::workflow::all(cfg).into_iter().filter(|w| w.research.is_some()) {
        let t = crate::guard::Task { title: "research".into(), workflow: w.name.clone(), scope: w.scope.clone(), ..Default::default() };
        let Ok(g) = crate::guard::Guards::new(cfg, Some(t)) else { continue };
        let open: Vec<&String> = files.iter().filter(|p| g.path(p).level.editable()).collect();
        out.insert(
            w.name.clone(),
            json!({ "files": open.iter().take(40).collect::<Vec<_>>(), "count": open.len(), "fenced": files.len() - open.len() }),
        );
    }
    Value::Object(out)
}

/// The repo as territories for the canvas: directory clusters (the top
/// directories, the biggest split into their children until there are about
/// eighteen) with their file counts and the fence each puts on them, under the
/// repository's rules and under each workflow (its scope included). Only
/// directory names and counts leave: a hidden area stays blank.
fn territories(r: &Repo, cfg: &crate::config::Config) -> anyhow::Result<Value> {
    use crate::guard::{Guards, Level, Task};
    use std::collections::BTreeSet;
    let files: Vec<String> =
        r.run(&["ls-files", "-z"]).unwrap_or_default().split('\0').filter(|p| !p.is_empty()).map(String::from).collect();
    let dir = |p: &str| p.rsplit_once('/').map(|x| x.0.to_string()).unwrap_or_else(|| ".".into());
    // a file belongs to the deepest area that holds it
    let area_in = |areas: &BTreeSet<String>, p: &str| -> String {
        let mut d = dir(p);
        loop {
            if areas.contains(&d) {
                return d;
            }
            match d.rsplit_once('/') {
                Some((up, _)) => d = up.to_string(),
                None => return ".".into(),
            }
        }
    };
    let child = |area: &str, p: &str| -> Option<String> {
        let rest = if area == "." { p } else { p.strip_prefix(area)?.strip_prefix('/')? };
        rest.split_once('/').map(|(c, _)| if area == "." { c.to_string() } else { format!("{area}/{c}") })
    };
    let mut areas: BTreeSet<String> = BTreeSet::from([".".to_string()]);
    let mut done: BTreeSet<String> = BTreeSet::new();
    while areas.len() < 18 {
        let mut size: std::collections::HashMap<String, usize> = Default::default();
        for p in &files {
            *size.entry(area_in(&areas, p)).or_default() += 1;
        }
        let Some((big, _)) = size.iter().filter(|(a, _)| !done.contains(*a)).max_by_key(|(a, n)| (**n, std::cmp::Reverse((*a).clone())))
        else {
            break;
        };
        let big = big.clone();
        let kids: BTreeSet<String> = files.iter().filter(|p| area_in(&areas, p) == big).filter_map(|p| child(&big, p)).collect();
        done.insert(big.clone());
        if kids.is_empty() || areas.len() + kids.len() > 28 {
            continue;
        }
        areas.extend(kids);
    }
    // an area left with no files of its own (all went to its children) goes
    let owner: Vec<String> = files.iter().map(|p| area_in(&areas, p)).collect();
    areas.retain(|a| owner.contains(a));
    let areas: Vec<String> = areas.into_iter().collect();
    let depth = areas.iter().map(|a| a.matches('/').count() + 1).max().unwrap_or(1);
    let in_area = |area: &str| -> Vec<&String> { files.iter().zip(&owner).filter(|(_, o)| o.as_str() == area).map(|(p, _)| p).collect() };
    let rank = |l: Level| l as u8;
    // the fence an area carries: the level most of its files share, ties to the stricter
    let fence = |g: &Guards, area: &str| -> Value {
        let mut counts = [0usize; 5];
        for p in in_area(area) {
            counts[rank(g.path(p).level) as usize] += 1;
        }
        let top = (0..5).max_by_key(|&i| (counts[i], i)).unwrap_or(0);
        let lv = [Level::Open, Level::Review, Level::Scope, Level::Locked, Level::Hidden][top];
        json!({ "level": lv, "mixed": counts.iter().filter(|&&c| c > 0).count() > 1 })
    };
    let base = Guards::new(cfg, None)?;
    let flows: Vec<(String, Guards)> = crate::workflow::all(cfg)
        .into_iter()
        .filter_map(|w| {
            let t = Task { title: "canvas".into(), workflow: w.name.clone(), scope: w.scope.clone(), ..Default::default() };
            Guards::new(cfg, Some(t)).ok().map(|g| (w.name.clone(), g))
        })
        .collect();
    let out: Vec<Value> = areas
        .iter()
        .map(|a| {
            let b = fence(&base, a);
            let hidden = b["level"] == json!(Level::Hidden);
            let wf: serde_json::Map<String, Value> = flows.iter().map(|(n, g)| (n.clone(), fence(g, a))).collect();
            json!({
                "path": a,
                "files": if hidden { 0 } else { in_area(a).len() },
                "base": b,
                "workflows": wf,
            })
        })
        .collect();
    Ok(json!({ "areas": out, "depth": depth }))
}

/// What a seat would recall about `target`, read through its own fences: its
/// workflow and scope as drawn (saved or not), so the preview follows the brush.
fn recall_for(r: &Repo, target: &str, workflow: &str, scope: &[String]) -> anyhow::Result<Value> {
    let cfg = crate::config::Config::load(&r.root)?;
    let st = Store::open(r)?;
    let t = crate::guard::Task { title: "recall".into(), workflow: workflow.into(), scope: scope.to_vec(), ..Default::default() };
    let g = crate::guard::Guards::new(&cfg, Some(t))?;
    let got = crate::memory::recall(r, &st, Some(target), None, 24)?;
    // a target is repo, file:<path> or symbol:<path>:<name>
    let path_of = |t: &str| {
        t.strip_prefix("file:")
            .or_else(|| t.strip_prefix("symbol:").map(|s| s.rsplit_once(':').map(|x| x.0).unwrap_or(s)))
            .map(String::from)
    };
    let keep: Vec<_> = got.into_iter().filter(|m| path_of(&m.target).map_or(true, |p| g.path(&p).level.readable())).collect();
    Ok(json!({ "recalled": keep }))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct AgentReq {
    title: String,
    scope: Vec<String>,
    target: String,
    text: String,
    id: u64,
    workflow: String,
    description: String,
    path: String,
    agent: String,
    rules: Vec<crate::config::GuardRule>,
    workflows: Vec<crate::workflow::Workflow>,
    agents: Option<crate::config::Agents>,
    name: String,
    teams: Vec<crate::config::Team>,
    /// Which agents to install a workflow for.
    targets: Vec<String>,
    /// Hub canvas positions to keep on refs/kula/meta.
    layout: std::collections::BTreeMap<String, [f64; 2]>,
}

async fn agents_action(State(s): State<AppState>, Path(action): Path<String>, Json(a): Json<AgentReq>) -> ApiResult {
    blocking(move || {
        let r = &s.repo;
        Ok(match action.as_str() {
            "task_start" => json!(crate::guard::task_start(
                r,
                &a.title,
                a.scope.into_iter().map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect(),
                (!a.workflow.is_empty()).then_some(a.workflow.as_str()),
                &r.user()
            )?),
            "memory_edit" => json!(crate::memory::edit(
                r,
                &Store::open(r)?,
                a.id,
                (!a.text.is_empty()).then_some(a.text.as_str()),
                (!a.target.is_empty()).then_some(a.target.as_str())
            )?),
            "memory_stale" => json!(crate::memory::mark_stale(r, a.id)?),
            "guards_save" => {
                crate::config::set_guards(&r.root, &a.rules)?;
                json!({ "ok": true })
            }
            "workflows_save" => {
                crate::config::set_workflows(&r.root, &a.workflows)?;
                json!({ "ok": true })
            }
            "settings_save" => {
                let ag = a.agents.ok_or_else(|| anyhow!("agents settings required"))?;
                crate::config::set_agents(&r.root, &ag)?;
                json!({ "ok": true })
            }
            "doc_read" => json!({ "path": a.path, "text": crate::agents::doc_read(r, &a.path)? }),
            "doc_save" => {
                crate::agents::doc_save(r, &a.path, &a.text)?;
                json!({ "ok": true })
            }
            "docs_sync" => json!({ "written": crate::agents::sync(r, &[])? }),
            "brief" => json!({ "text": crate::agents::brief(&crate::config::Config::load(&r.root)?) }),
            "connect" => {
                // connecting also writes the brief, so the agent reads the fences and workflows on its first turn
                let mut files: Vec<String> = crate::agents::connect(&r.root, &a.agent)?.into_iter().map(String::from).collect();
                files.extend(crate::agents::sync(r, &[])?);
                json!({ "files": files })
            }
            "suggestion_accept" => json!(crate::agents::accept(r, a.id)?),
            "suggestion_dismiss" => {
                crate::agents::dismiss(r, a.id)?;
                json!({ "ok": true })
            }
            "explain" => {
                // Why a seat may or may not touch a file or symbol. The seat is
                // found by team `name` and seat `agent` (its name or agent id),
                // in the posted `teams` when the hub has unsaved edits.
                let cfg = crate::config::Config::load(&r.root)?;
                let teams = if a.teams.is_empty() { cfg.teams.clone() } else { a.teams.clone() };
                let seat = teams.iter().filter(|t| a.name.is_empty() || t.name == a.name).find_map(|t| {
                    t.members
                        .iter()
                        .find(|m| !a.agent.is_empty() && (m.name == a.agent || m.agent == a.agent))
                        .map(|m| (t.name.clone(), m.clone()))
                });
                let g = match seat {
                    Some((team, m)) => crate::guard::Guards::for_seat(&cfg, &team, &m, None, None)?,
                    None => crate::guard::Guards::load(r)?,
                };
                let path = a.path.trim_start_matches("./").to_string();
                json!(g.explain(&path, (!a.target.is_empty()).then_some(a.target.as_str())))
            }
            "preview" => {
                // The fence map a workflow would draw, without starting it.
                let cfg = crate::config::Config::load(&r.root)?;
                let t = crate::guard::Task {
                    title: "preview".into(),
                    workflow: a.workflow.clone(),
                    scope: crate::workflow::find(&cfg, &a.workflow).map(|w| w.scope).unwrap_or_default(),
                    ..Default::default()
                };
                let g = crate::guard::Guards::new(&cfg, (!a.workflow.is_empty()).then_some(t))?;
                let st = Store::open(r)?;
                let mut levels = serde_json::Map::new();
                for n in st.nodes_where("kind != 'package'", [])? {
                    let v = g.node(&n);
                    if v.level != crate::guard::Level::Open {
                        levels.insert(n.id.to_string(), json!(v.level));
                    }
                }
                json!({ "levels": levels })
            }
            "territories" => territories(r, &crate::config::Config::load(&r.root)?)?,
            "recall" => recall_for(r, &a.target, &a.workflow, &a.scope)?,
            "teams_preview" => {
                let (before, after) = crate::config::preview_teams(&r.root, &a.teams)?;
                json!({ "before": before, "after": after })
            }
            "layout_save" => {
                // positions only: finite numbers, a bounded id, at most 2000 nodes
                let mut m = meta::load(r)?;
                m.layout = a.layout.into_iter().filter(|(k, v)| k.len() <= 200 && v.iter().all(|x| x.is_finite())).take(2000).collect();
                meta::save(r, &m, "hub layout")?;
                json!({ "ok": true, "nodes": m.layout.len() })
            }
            "teams_save" => {
                crate::config::set_teams(&r.root, &a.teams)?;
                json!({ "ok": true })
            }
            "team_start" => json!(crate::guard::team_start(r, &a.name, &format!("user:{}", r.user()))?),
            "team_stop" => json!(crate::guard::team_stop(r)?),
            "team_prompt" => {
                // previewed from the editor: the team as it is on screen, saved or not
                let cfg = crate::config::Config::load(&r.root)?;
                let t = a.teams.first().ok_or_else(|| anyhow!("send the team"))?;
                let m = t.members.iter().find(|m| m.key() == a.agent).ok_or_else(|| anyhow!("{} is not in the team", a.agent))?;
                json!({ "text": crate::agents::team_prompt(&cfg, t, m) })
            }
            "research_start" => json!(crate::research::start(r, &a.workflow, &format!("user:{}", r.user()), true)?),
            "research_stop" => json!(crate::research::stop(r)?),
            "workflow_rename" => {
                crate::research::rename_workflow(r, &a.workflow, &a.name)?;
                json!({ "ok": true })
            }
            "skill_save" => {
                crate::skills::save(&r.root, &a.name, &a.description, &a.text)?;
                json!({ "written": crate::skills::sync(&r.root)? })
            }
            "skill_delete" => {
                crate::skills::remove(&r.root, &a.name)?;
                json!({ "ok": true })
            }
            "skills_sync" => json!({ "written": crate::skills::sync(&r.root)? }),
            "skill_adopt" => json!({ "written": crate::skills::adopt(&r.root, &a.agent, &a.name)? }),
            "workflow_install" => {
                let cfg = crate::config::Config::load(&r.root)?;
                let ids: Vec<&str> = a.targets.iter().map(String::as_str).collect();
                json!({ "files": crate::agents::install_workflow(&r.root, &cfg, &a.workflow, &ids)? })
            }
            "hooks_install" => json!({ "installed": crate::project::hooks_install(r)? }),
            "task_done" => json!(crate::guard::task_done(r)?),
            "remember" => json!(crate::memory::remember(r, &Store::open(r)?, &a.target, &a.text, &r.user())?),
            "confirm" => json!(crate::memory::confirm(r, &Store::open(r)?, a.id)?),
            "forget" => {
                meta::note_rm(r, a.id)?;
                json!({ "ok": true })
            }
            other => return Err(anyhow!("unknown action {other}")),
        })
    })
    .await
}

#[derive(Deserialize)]
struct SparqlReq {
    query: String,
    #[serde(default)]
    limit: Option<usize>,
}

async fn kg_sparql(State(s): State<AppState>, Json(q): Json<SparqlReq>) -> ApiResult {
    blocking(move || {
        let st = Store::open(&s.repo)?;
        let t0 = std::time::Instant::now();
        let mut v = crate::kg::sparql(&s.repo, &st, &q.query, q.limit.unwrap_or(500).min(5000))?;
        v["millis"] = json!(t0.elapsed().as_millis());
        Ok(v)
    })
    .await
}

async fn kg_export(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let f = q.get("format").cloned().unwrap_or_else(|| "ttl".into());
        let st = Store::open(&s.repo)?;
        let bytes = crate::kg::export(&s.repo, &st, &f)?;
        Ok(json!({ "format": f, "text": String::from_utf8_lossy(&bytes) }))
    })
    .await
}

/// Example queries and the vocabulary, for the Query view.
async fn kg_examples() -> ApiResult {
    let examples: Vec<Value> = crate::kg::EXAMPLES.iter().map(|(t, q)| json!({ "title": t, "query": q })).collect();
    let vocab: Vec<Value> =
        crate::kg::SCHEMA.iter().map(|(t, what, doc)| json!({ "term": format!("kula:{t}"), "kind": what, "doc": doc })).collect();
    let prefixes: Vec<Value> = crate::kg::PREFIXES.iter().map(|(p, iri)| json!({ "prefix": p, "iri": iri })).collect();
    Ok(Json(json!({ "examples": examples, "vocabulary": vocab, "prefixes": prefixes })))
}

// ---------------------------------------------------------------- meta

async fn meta_all(State(s): State<AppState>) -> ApiResult {
    // P1: issues/proposals/notes live in refs/kula/meta – reload only when the
    // ref, .kula or the git state moves (fingerprinted by cache::cached).
    let root = s.repo.root.clone();
    blocking(move || crate::cache::cached("meta", &root, || Ok(json!(meta::load(&s.repo)?)))).await
}

#[derive(Deserialize)]
struct MetaReq {
    title: Option<String>,
    body: Option<String>,
    #[serde(default)]
    labels: Vec<String>,
    #[serde(default)]
    anchors: Vec<String>,
    base: Option<String>,
    head: Option<String>,
    target: Option<String>,
    status: Option<String>,
}

async fn meta_action(State(s): State<AppState>, Path((kind, action)): Path<(String, String)>, Json(m): Json<MetaReq>) -> ApiResult {
    blocking(move || {
        let r = &s.repo;
        let body = m.body.clone().unwrap_or_default();
        let id = || -> anyhow::Result<u64> { action.parse().map_err(|_| anyhow!("bad id")) };
        let v = match (kind.as_str(), action.as_str()) {
            ("issues", "new") => json!(meta::issue_new(r, m.title.as_deref().unwrap_or("untitled"), &body, m.labels, m.anchors)?),
            ("proposals", "new") => json!(meta::proposal_new(
                r,
                m.title.as_deref().unwrap_or("untitled"),
                &body,
                m.base.as_deref().unwrap_or("main"),
                &m.head.clone().unwrap_or_else(|| r.branch())
            )?),
            ("notes", "new") => json!(meta::note_add(r, m.target.as_deref().unwrap_or("repo"), &body)?),
            ("issues", _) if m.status.is_some() => json!(meta::issue_set_status(r, id()?, m.status.as_deref().unwrap())?),
            ("proposals", _) if m.status.as_deref() == Some("merged") => json!(meta::proposal_merge(r, id()?)?),
            ("proposals", _) if m.status.is_some() => json!(meta::proposal_set_status(r, id()?, m.status.as_deref().unwrap())?),
            ("issues" | "proposals", _) => {
                meta::comment(r, id()?, &body)?;
                json!({ "ok": true })
            }
            ("notes", _) if m.status.as_deref() == Some("deleted") => {
                meta::note_rm(r, id()?)?;
                json!({ "ok": true })
            }
            ("notes", _) => json!(meta::note_edit(r, id()?, &body)?),
            _ => return Err(anyhow!("unknown {kind}/{action}")),
        };
        Ok(v)
    })
    .await
}

/// The issue desk: full drafts, bulk patches, comment edits, deletes and settings.
async fn issues_action(State(s): State<AppState>, Path(action): Path<String>, Json(b): Json<Value>) -> ApiResult {
    blocking(move || {
        let r = &s.repo;
        let ids: Vec<u64> = serde_json::from_value(b.get("ids").cloned().unwrap_or(json!([])))?;
        let v = match action.as_str() {
            "create" => json!(meta::issue_create(r, serde_json::from_value(b)?)?),
            "patch" => json!(meta::issue_patch(r, &ids, &serde_json::from_value(b.get("patch").cloned().unwrap_or(json!({})))?)?),
            "comment" => {
                let id = b["id"].as_u64().ok_or_else(|| anyhow!("no id"))?;
                let idx = b["index"].as_u64().ok_or_else(|| anyhow!("no index"))? as usize;
                json!(meta::issue_comment_edit(r, id, idx, b["body"].as_str())?)
            }
            "delete" => json!({ "deleted": meta::issue_delete(r, &ids)? }),
            "config" => {
                let renames: Vec<(String, String, String)> = serde_json::from_value(b.get("renames").cloned().unwrap_or(json!([])))?;
                json!(meta::issue_config_save(r, serde_json::from_value(b.get("config").cloned().unwrap_or(json!({})))?, &renames)?)
            }
            _ => return Err(anyhow!("unknown issues/{action}")),
        };
        Ok(v)
    })
    .await
}

// A1: fence-path verdict endpoint – read-only. The Fences tab asks what one
// path would get for the task's fences and for each agent's (a team member
// may sit under a different workflow), without starting anything.

async fn agent_path_verdict(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let r = &s.repo;
        let path = q.get("path").cloned().unwrap_or_default();
        anyhow::ensure!(!path.is_empty(), "send ?path=");
        let g = crate::guard::Guards::load(r)?;
        let task = g.path(&path);
        let mut agents = serde_json::Map::new();
        for c in crate::agents::connections(&r.root) {
            if let Ok(g) = crate::guard::Guards::for_agent(r, Some(c.id)) {
                agents.insert(c.id.to_string(), json!(g.path(&path)));
            }
        }
        Ok(json!({ "path": path, "task": task, "agents": agents }))
    })
    .await
}

/// Languages in this repository: built in, installed packs, and packs it could use.
async fn langs_get(State(s): State<AppState>) -> ApiResult {
    blocking(move || {
        let detected: Vec<Value> = index::languages(&s.repo.root)
            .into_iter()
            .map(|(id, files, parsed)| {
                let p = index::packs::get(id);
                json!({
                    "id": id,
                    "name": p.map(|p| p.name.as_str()).unwrap_or(id),
                    "files": files,
                    "indexed": parsed,
                    "builtin": index::langs::is_core(id),
                    "tier": p.map(|p| p.tier.as_str()).unwrap_or(""),
                })
            })
            .collect();
        let installed: Vec<&str> =
            index::packs::all().iter().filter(|p| index::packs::is_installed(&p.id)).map(|p| p.id.as_str()).collect();
        Ok(json!({ "detected": detected, "installed": installed, "available": index::packs::all().len() }))
    })
    .await
}

#[derive(serde::Deserialize)]
struct LangAdd {
    ids: Vec<String>,
}

/// Install packs from the kula release (sha256-checked), then reindex.
async fn langs_add(State(s): State<AppState>, Json(b): Json<LangAdd>) -> ApiResult {
    blocking(move || {
        let ids: Vec<&str> = b.ids.iter().map(String::as_str).filter(|id| index::packs::get(id).is_some()).collect();
        if ids.is_empty() {
            anyhow::bail!("no such language pack");
        }
        let done = index::packs::download(&ids, false)?;
        let stats = index::run(&s.repo, true)?;
        Ok(json!({ "installed": done, "stats": stats }))
    })
    .await
}

async fn clean_get(State(s): State<AppState>) -> ApiResult {
    blocking(move || {
        let r = &s.repo;
        Ok(json!({ "policy": crate::clean::policy(r), "size_bytes": crate::clean::size(&r.kula_dir()) }))
    })
    .await
}

async fn clean_set(State(s): State<AppState>, Json(p): Json<crate::clean::Policy>) -> ApiResult {
    blocking(move || Ok(json!(crate::clean::set_policy(&s.repo, p)?))).await
}

async fn clean_now(State(s): State<AppState>) -> ApiResult {
    blocking(move || {
        s.snapshots.lock().unwrap().clear();
        Ok(json!(crate::clean::run(&s.repo, std::time::Duration::ZERO, false)?))
    })
    .await
}

/// Once nobody has used the UI for the timer, clean once (and drop cached
/// revision graphs from memory), then wait for the next stretch of use.
fn spawn_idle_clean(state: AppState) {
    tokio::spawn(async move {
        let mut cleaned_at = 0u64;
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            let after = crate::clean::policy(&state.repo).after_min as u64 * 60;
            let used = state.used.load(std::sync::atomic::Ordering::Relaxed);
            let now = meta::now() as u64;
            if after == 0 || cleaned_at >= used || now.saturating_sub(used) < after {
                continue;
            }
            cleaned_at = now;
            let s = state.clone();
            let _ = tokio::task::spawn_blocking(move || {
                s.snapshots.lock().unwrap().clear();
                if let Ok(r) = crate::clean::run(&s.repo, std::time::Duration::from_secs(after), false) {
                    if r.freed_bytes > 0 {
                        eprintln!("  idle {} min: freed {}", after / 60, crate::clean::human(r.freed_bytes));
                    }
                }
            })
            .await;
        }
    });
}

pub fn router(repo: Repo, token: String) -> Router {
    let state = AppState {
        repo,
        token: Arc::new(token),
        snapshots: Default::default(),
        used: Arc::new(meta::now().max(0).try_into().unwrap_or(0).into()),
    };
    spawn_idle_clean(state.clone());
    Router::new()
        .route("/api/clean", get(clean_get).post(clean_set))
        .route("/api/langs", get(langs_get))
        .route("/api/langs/add", post(langs_add))
        .route("/api/clean/now", post(clean_now))
        .route("/api/repo", get(repo_info))
        .route("/api/index", post(reindex))
        .route("/api/index/progress", get(index_progress))
        .route("/api/agent/pre_edit/{id}", get(agent_pre_edit))
        .route("/api/usage", get(usage_get))
        .route("/api/usage/live", get(usage_live))
        // A1: fence-path verdict endpoint (see the A1 block above).
        .route("/api/agent/guard_path", get(agent_path_verdict))
        .route("/api/agent/verify", get(agent_verify))
        .route("/api/graph", get(graph_data))
        .route("/api/search", get(search))
        .route("/api/near", get(near))
        .route("/api/graphdiff", get(graph_diff))
        .route("/api/history/{id}", get(history))
        .route("/api/overview", get(overview))
        .route("/api/symbol/{id}", get(symbol))
        .route("/api/impact/{id}", get(impact))
        .route("/api/flows", get(flows))
        // N1: variables inside symbols (see the N1 block above).
        .route("/api/map/inner", get(map_inner))
        .route("/api/flowmap", get(flowmap))
        .route("/api/fence/explain", get(fence_explain))
        .route("/api/seats", get(seats))
        .route("/api/runs", get(runs_list))
        .route("/api/runs/{id}", get(run_detail))
        .route("/api/runs/{id}/synopsis", get(run_synopsis))
        .route("/api/runs/{id}/events", get(run_events))
        .route("/api/changelog", get(runs_changelog))
        // B7: agent attribution (see the B7 block above).
        .route("/api/blame/agents", get(blame_agents))
        .route("/api/runs/{id}/changelog", get(run_changelog))
        .route("/api/deploy", post(deploy))
        .route("/api/schedules", get(schedules))
        .route("/api/schedules/{key}/pause", post(schedule_pause))
        .route("/api/isolate", post(isolate))
        .route("/api/scopes", get(scopes))
        .route("/api/scopes/{action}", post(scopes_action))
        .route("/api/file", get(file))
        .route("/api/compare", get(compare))
        .route("/api/git/status", get(git_status))
        .route("/api/git/log", get(git_log))
        .route("/api/git/branches", get(git_branches))
        .route("/api/git/overview", get(git_overview))
        .route("/api/store", get(store_summary))
        .route("/api/store/status", get(store_status))
        .route("/api/store/log", get(store_log))
        .route("/api/store/show", get(store_show))
        .route("/api/store/{action}", post(store_action))
        .route("/api/ops", get(ops_list))
        .route("/api/ops/{id}", get(op_detail))
        .route("/api/ops/undo", post(ops_undo))
        .route("/api/saves", get(saves_list))
        .route("/api/extensions/sources", get(ext_sources))
        .route("/api/extensions/browse", get(ext_browse))
        .route("/api/extensions/installed", get(ext_installed))
        .route("/api/extensions/catalog.json", get(ext_export))
        .route("/api/extensions/{action}", post(ext_action))
        .route("/api/git/diff", get(git_diff))
        .route("/api/git/show/{sha}", get(git_show))
        .route("/api/git/{action}", post(git_action))
        .route("/api/meta", get(meta_all))
        .route("/api/agents", get(agents_info))
        .route("/api/agents/events", get(agents_events))
        .route("/api/agents/{action}", post(agents_action))
        // K2: unified agent config (see the K2 block at the end of this file).
        // under /api/agent/ (GET namespace): axum merges a static path into the
        // sibling /api/agents/{action} MethodRouter, so a GET there answers 405
        .route("/api/agent/config_matrix", get(k2_config_matrix))
        .route("/api/agent/skill_detail", get(k2_skill_detail))
        .route("/api/agent/skill_diff", get(k2_skill_diff))
        .route("/api/agent/memory_layers", get(k2_memory_layers))
        .route("/api/agent/mcp_sync", post(k2_mcp_sync))
        .route("/api/kg/sparql", post(kg_sparql))
        .route("/api/kg/export", get(kg_export))
        .route("/api/kg/examples", get(kg_examples))
        .route("/api/meta/{kind}/{action}", post(meta_action))
        .route("/api/issues/{action}", post(issues_action))
        .fallback(static_file)
        .layer(middleware::from_fn_with_state(state.clone(), guard))
        .with_state(state)
}

/// Keep the graph honest: reindex in the background whenever HEAD moves.
fn spawn_auto_reindex(repo: Repo) {
    tokio::spawn(async move {
        // Check straight away (a first run indexes behind the UI's loader), then every 3s.
        let mut first = true;
        loop {
            if !first {
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            }
            first = false;
            let r = repo.clone();
            let _ = tokio::task::spawn_blocking(move || {
                if Store::freshness(&r) != "current" {
                    let _ = index::run(&r, true);
                }
            })
            .await;
        }
    });
}

pub fn serve(repo: Repo, port: u16, open_browser: bool) -> anyhow::Result<()> {
    let token = std::env::var("KULA_TOKEN").unwrap_or_else(|_| random_token());
    let rt = tokio::runtime::Runtime::new()?;
    rt.block_on(async move {
        let name = repo.name();
        spawn_auto_reindex(repo.clone());
        crate::orch::schedule::spawn(repo.root.clone());
        let app = router(repo, token);
        // Try the requested port, then the next few.
        let mut listener = None;
        for p in port..port.saturating_add(20) {
            if let Ok(l) = tokio::net::TcpListener::bind(("127.0.0.1", p)).await {
                listener = Some(l);
                break;
            }
        }
        let listener = listener.ok_or_else(|| anyhow!("no free port near {port}"))?;
        let addr = listener.local_addr()?;
        let url = format!("http://localhost:{}", addr.port());
        println!("{} {} is live at {}", crate::term::accent("◯"), crate::term::bold(&name), crate::term::bold(&url));
        println!("  {}", crate::term::dim("ctrl+c to stop"));
        if open_browser {
            let _ = open::that(&url);
        }
        axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = tokio::signal::ctrl_c().await;
            })
            .await?;
        Ok(())
    })
}

// ============================================================ K2 · unified agent
// config: skills, rules, MCP, memory layers. Everything below this marker calls
// into src/agent_config.rs and src/skills.rs; no caching changes here (P1 owns
// those). Routes are registered in `router` under the same K2 marker.

/// GET /api/agents/config_matrix – what each agent has for MCP servers and
/// rules files, against the shared source in .agents/mcp.json.
async fn k2_config_matrix(State(s): State<AppState>) -> ApiResult {
    blocking(move || Ok(json!(crate::agent_config::matrix(&s.repo.root)?))).await
}

/// GET /api/agents/skill_detail?name= – one skill: per-agent copy states, its
/// files, and which workflows and teams mention it.
async fn k2_skill_detail(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let name = q.get("name").cloned().unwrap_or_default();
        anyhow::ensure!(!name.is_empty(), "send ?name=");
        let s0 = crate::skills::list(&s.repo.root).into_iter().find(|x| x.name == name).ok_or_else(|| anyhow!("no skill {name:?}"))?;
        Ok(json!({ "skill": s0, "usage": crate::agent_config::skill_usage(&s.repo.root, &name) }))
    })
    .await
}

/// GET /api/agents/skill_diff?name=&agent= – the unified diff a sync would
/// apply: the agent's copy against the source. None when there is no copy.
async fn k2_skill_diff(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let name = q.get("name").cloned().unwrap_or_default();
        let agent = q.get("agent").cloned().unwrap_or_default();
        anyhow::ensure!(!name.is_empty() && !agent.is_empty(), "send ?name=&agent=");
        let diff = crate::skills::diff(&s.repo.root, &agent, &name);
        Ok(json!({ "name": name, "agent": agent, "diff": diff }))
    })
    .await
}

/// GET /api/agents/memory_layers – every memory with its layer derived from
/// what exists: scope (task / workflow / repo) and provenance (agent, commit,
/// symbol). No new storage.
async fn k2_memory_layers(State(s): State<AppState>) -> ApiResult {
    blocking(move || Ok(json!(crate::agent_config::memory_layers(&s.repo)?))).await
}

#[derive(Deserialize)]
struct McpSyncReq {
    name: String,
}

/// POST /api/agents/mcp_sync – sync one MCP server definition from
/// .agents/mcp.json into every agent's own config (merge, never clobber).
async fn k2_mcp_sync(State(s): State<AppState>, Json(a): Json<McpSyncReq>) -> ApiResult {
    blocking(move || Ok(json!({ "written": crate::agent_config::mcp_sync(&s.repo.root, &a.name)? }))).await
}

// K2 route lines live in `router`, marked with the same K2 comment.

// ------------------------------------------------------------------ worktrees, kulastore, extensions

async fn git_overview(State(s): State<AppState>) -> ApiResult {
    blocking(move || Ok(serde_json::to_value(s.repo.overview()?)?)).await
}

async fn store_summary(State(s): State<AppState>) -> ApiResult {
    blocking(move || Ok(serde_json::to_value(crate::kulastore::summary(&s.repo)?)?)).await
}

async fn store_status(State(s): State<AppState>) -> ApiResult {
    blocking(move || Ok(json!({ "entries": crate::kulastore::status(&s.repo)? }))).await
}

async fn store_log(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let n = q.get("limit").and_then(|v| v.parse().ok()).unwrap_or(40usize).min(400);
        Ok(json!({ "log": crate::kulastore::log(&s.repo, n)? }))
    })
    .await
}

async fn store_show(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let path = q.get("path").cloned().unwrap_or_default();
        if let Some(r) = q.get("rev") {
            crate::git::validate_rev(r)?;
        }
        Ok(json!({ "path": path, "text": crate::kulastore::show(&s.repo, &path, q.get("rev").map(String::as_str))? }))
    })
    .await
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct StoreReq {
    sections: Vec<String>,
    paths: Vec<String>,
    message: Option<String>,
    rev: Option<String>,
    overwrite: bool,
    remote: Option<String>,
}

async fn store_action(State(s): State<AppState>, Path(action): Path<String>, Json(a): Json<StoreReq>) -> ApiResult {
    blocking(move || {
        let r = &s.repo;
        let remote = a.remote.clone().unwrap_or_else(|| "origin".into());
        if remote.starts_with('-') || remote.contains(char::is_whitespace) {
            anyhow::bail!("bad remote");
        }
        Ok(match action.as_str() {
            "snapshot" => serde_json::to_value(crate::kulastore::snapshot(r, &a.sections, a.message.as_deref())?)?,
            "restore" => {
                if let Some(rev) = &a.rev {
                    crate::git::validate_rev(rev)?;
                }
                serde_json::to_value(crate::kulastore::restore(r, &a.paths, a.rev.as_deref(), a.overwrite)?)?
            }
            "push" => json!({ "out": crate::kulastore::push(r, &remote)? }),
            "pull" => json!({ "out": crate::kulastore::pull(r, &remote)? }),
            _ => anyhow::bail!("unknown store action {action:?}"),
        })
    })
    .await
}

async fn ext_sources(State(s): State<AppState>) -> ApiResult {
    blocking(move || Ok(json!({ "sources": crate::extensions::sources(&s.repo) }))).await
}

async fn ext_browse(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    blocking(move || {
        let g = |k: &str| q.get(k).map(String::as_str);
        let page = crate::extensions::browse(
            &s.repo,
            g("source").unwrap_or("store"),
            g("q").unwrap_or(""),
            g("kind").filter(|k| !k.is_empty()),
            g("cursor").filter(|c| !c.is_empty()),
            g("refresh") == Some("1"),
        )?;
        Ok(serde_json::to_value(page)?)
    })
    .await
}

async fn ext_installed(State(s): State<AppState>) -> ApiResult {
    blocking(move || Ok(json!({ "installed": crate::extensions::installed(&s.repo) }))).await
}

async fn ext_export(State(s): State<AppState>) -> ApiResult {
    blocking(move || crate::extensions::export_catalog(&s.repo)).await
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ExtReq {
    entry: Option<crate::extensions::Entry>,
    draft: Option<crate::extensions::Draft>,
    kind: String,
    name: String,
    spec: String,
    label: Option<String>,
    id: String,
    overwrite: bool,
}

async fn ext_action(State(s): State<AppState>, Path(action): Path<String>, Json(a): Json<ExtReq>) -> ApiResult {
    blocking(move || {
        let r = &s.repo;
        Ok(match action.as_str() {
            "install" => serde_json::to_value(crate::extensions::install(
                r,
                a.entry.as_ref().ok_or_else(|| anyhow!("entry missing"))?,
                a.overwrite,
            )?)?,
            "uninstall" => json!({ "removed": crate::extensions::uninstall(r, &a.kind, &a.name)? }),
            "publish" => serde_json::to_value(crate::extensions::publish(r, a.draft.as_ref().ok_or_else(|| anyhow!("draft missing"))?)?)?,
            "unpublish" => {
                crate::extensions::unpublish(r, &a.kind, &a.name)?;
                json!({ "ok": true })
            }
            "add-source" => serde_json::to_value(crate::extensions::add_source(r, &a.spec, a.label.as_deref())?)?,
            "remove-source" => {
                crate::extensions::remove_source(r, &a.id)?;
                json!({ "ok": true })
            }
            _ => anyhow::bail!("unknown extensions action {action:?}"),
        })
    })
    .await
}

// –– Swarm op log (B2) ––

/// GET /api/ops – the swarm op log, newest first.
#[derive(Deserialize)]
struct OpsQuery {
    #[serde(default)]
    limit: Option<usize>,
}
async fn ops_list(State(s): State<AppState>, axum::extract::Query(q): axum::extract::Query<OpsQuery>) -> ApiResult {
    blocking(move || {
        let limit = q.limit.unwrap_or(50);
        let mut head = crate::ops::head(&s.repo);
        let list = crate::ops::ops(&s.repo, limit)?;
        if head.is_none() {
            head = list.first().map(|o| o.id.clone());
        }
        Ok(json!({ "head": head, "ops": list }))
    })
    .await
}

/// GET /api/ops/{id} – one op and the view it recorded.
async fn op_detail(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult {
    blocking(move || Ok(json!(crate::ops::op(&s.repo, &id)?))).await
}

#[derive(Deserialize)]
struct UndoBody {
    /// Op id (or short sha) or save ref `refs/kula/saves/<seat>/<n>`.
    op: String,
    /// The run id to record the undo op under (optional).
    #[serde(default)]
    run: Option<String>,
}
/// POST /api/ops/undo – append an undo op and reset the seats' worktrees.
async fn ops_undo(State(s): State<AppState>, Json(o): Json<UndoBody>) -> ApiResult {
    blocking(move || {
        let run = o.run.unwrap_or_else(|| format!("manual-{}", crate::meta::now()));
        let op = crate::ops::undo_to(&s.repo, &o.op, &run)?;
        Ok(json!(op))
    })
    .await
}

/// GET /api/saves?seat= – a seat's autosaves, newest first.
#[derive(Deserialize)]
struct SavesQuery {
    seat: String,
    #[serde(default)]
    limit: Option<usize>,
}
async fn saves_list(State(s): State<AppState>, axum::extract::Query(q): axum::extract::Query<SavesQuery>) -> ApiResult {
    blocking(move || {
        let list = crate::ops::saves(&s.repo, &q.seat, q.limit.unwrap_or(20))
            .into_iter()
            .map(|(refname, commit, tree, time)| json!({ "ref": refname, "commit": commit, "tree": tree, "time": time }))
            .collect::<Vec<_>>();
        Ok(json!({ "seat": q.seat, "saves": list }))
    })
    .await
}
