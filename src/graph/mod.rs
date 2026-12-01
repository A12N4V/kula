//! Graph analysis: communities, context, impact, trace, flows and diff impact.

use crate::git::Repo;
use crate::store::{Community, Node, Store};
use anyhow::{bail, Result};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

mod communities;
mod diff;
mod flowmap;
mod paths;
mod resolve;
pub use communities::detect_communities;
pub use diff::*;
pub use flowmap::*;
pub use paths::*;
pub use resolve::resolve_one;

#[derive(Serialize)]
pub struct Context {
    pub node: Node,
    pub community: Option<String>,
    pub callers: Vec<Node>,
    pub callees: Vec<Node>,
    pub children: Vec<Node>,
    pub imports: Vec<Node>,
    pub imported_by: Vec<Node>,
    pub container: Option<Node>,
    pub snippet: String,
    /// Edge tier to each caller, callee and import, by neighbour id.
    pub confidence: BTreeMap<i64, String>,
}

pub fn context(repo: &Repo, store: &Store, id: i64) -> Result<Context> {
    let Some(node) = store.node(id)? else { bail!("no node {id}") };
    let pick = |v: Vec<(Node, f64)>| v.into_iter().map(|x| x.0).collect::<Vec<_>>();
    let mut confidence = BTreeMap::new();
    let mut tiered = |v: Vec<(Node, String)>| -> Vec<Node> {
        v.into_iter()
            .map(|(n, c)| {
                // Several edges to one neighbour: report the surest.
                let e = confidence.entry(n.id).or_insert_with(|| c.clone());
                if conf_rank(&c) > conf_rank(e) {
                    *e = c;
                }
                n
            })
            .collect()
    };
    let callers = tiered(store.neighbours_conf(id, "CALLS", false)?);
    let callees = tiered(store.neighbours_conf(id, "CALLS", true)?);
    let children = pick(store.neighbours(id, "CONTAINS", true)?);
    let container = store.neighbours(id, "CONTAINS", false)?.into_iter().next().map(|x| x.0);
    let (imports, imported_by) = if node.kind == "file" {
        (tiered(store.neighbours_conf(id, "IMPORTS", true)?), tiered(store.neighbours_conf(id, "IMPORTS", false)?))
    } else {
        (vec![], vec![])
    };
    let community = store.conn.query_row("SELECT label FROM communities WHERE id = ?1", [node.community], |r| r.get(0)).ok();
    let snippet = read_lines(repo, &node.path, node.start_line, node.end_line.min(node.start_line + 80));
    Ok(Context { node, community, callers, callees, children, imports, imported_by, container, snippet, confidence })
}

pub fn read_lines(repo: &Repo, path: &str, start: i64, end: i64) -> String {
    let full = repo.root.join(path);
    // Refuse anything that escapes the repository.
    if path.contains("..") || !full.starts_with(&repo.root) {
        return String::new();
    }
    std::fs::read_to_string(full)
        .map(|s| s.lines().skip((start.max(1) - 1) as usize).take((end - start + 1).max(1) as usize).collect::<Vec<_>>().join("\n"))
        .unwrap_or_default()
}

#[derive(Serialize, Clone)]
pub struct ImpactHit {
    pub node: Node,
    pub depth: usize,
    pub via: Option<i64>,
    /// Weakest edge tier on the path from the root: resolved > inferred > guessed.
    pub confidence: String,
}

/// Rank of a confidence tier (higher is stronger).
pub fn conf_rank(c: &str) -> u8 {
    match c {
        "resolved" => 2,
        "inferred" => 1,
        _ => 0,
    }
}

#[derive(Serialize)]
pub struct CompareFile {
    pub status: String,
    pub path: String,
    pub symbols: Vec<Node>,
}

#[derive(Serialize)]
pub struct Compare {
    pub base: String,
    pub head: String,
    pub ahead: usize,
    pub behind: usize,
    pub commits: Vec<crate::git::Commit>,
    pub files: Vec<CompareFile>,
    pub touched: usize,
    pub affected: Vec<ImpactHit>,
    pub communities: Vec<String>,
    pub risk: String,
}

/// Branch comparison: git diff + which symbols changed + what they ripple into.
pub fn compare(repo: &Repo, store: Option<&Store>, base: &str, head: &str) -> Result<Compare> {
    let ranges = repo.changed_ranges(base, head)?;
    let (ahead, behind) = repo.ahead_behind(base, head);
    let commits = repo.log(200, Some(&format!("{base}..{head}")))?;
    let mut files = Vec::new();
    let mut touched_ids: Vec<i64> = Vec::new();
    for (status, path, rs) in ranges {
        let mut syms = Vec::new();
        if let Some(st) = store {
            let candidates = st.nodes_where("path = ?1 AND kind != 'file'", [&path])?;
            for n in candidates {
                let hit = rs.iter().any(|(a, b)| (*a as i64) <= n.end_line && (*b as i64) >= n.start_line);
                // Keep the innermost changed symbols (skip a class if a method inside changed).
                if hit {
                    syms.push(n);
                }
            }
            let inner: Vec<Node> = syms.iter().filter(|n| !syms.iter().any(|m| m.id != n.id && m.parent == Some(n.id))).cloned().collect();
            syms = inner;
            touched_ids.extend(syms.iter().map(|s| s.id));
        }
        files.push(CompareFile { status, path, symbols: syms });
    }
    let mut affected: Vec<ImpactHit> = Vec::new();
    let mut communities: HashSet<String> = HashSet::new();
    let touched: HashSet<i64> = touched_ids.iter().copied().collect();
    if let Some(st) = store {
        let mut seen = touched.clone();
        for id in &touched_ids {
            let imp = impact(st, *id, true, 4)?;
            communities.extend(imp.communities);
            for h in imp.hits {
                if seen.insert(h.node.id) {
                    affected.push(h);
                }
            }
        }
    }
    affected.sort_by_key(|h| h.depth);
    let mut communities: Vec<String> = communities.into_iter().collect();
    communities.sort();
    let risk = match (touched.len(), affected.len()) {
        (_, a) if a >= 40 => "high",
        (t, a) if t >= 10 || a >= 10 => "medium",
        (0, 0) => "none",
        _ => "low",
    };
    Ok(Compare {
        base: base.into(),
        head: head.into(),
        ahead,
        behind,
        commits,
        files,
        touched: touched.len(),
        affected,
        communities,
        risk: risk.into(),
    })
}

// ------------------------------------------------------------------ graph diff

// ------------------------------------------------------------------ overview / review queue
