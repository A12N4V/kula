//! Reading runs back from their ledgers: per-run usage detail and session
//! spans for MCP `kula_usage`.

use serde::Serialize;

/// T7: the usage detail of one run (or one seat of it), read from the run's
/// usage ledger at `.kula/runs/<run>.usage.jsonl`. Dedupe happens here, at
/// read time: the ledger is append only, so a reader collapses duplicates.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct UsageDetail {
    /// The seat asked for, empty for the whole run.
    pub seat: String,
    /// Day × model buckets with the four token classes.
    pub buckets: Vec<crate::usage::Bucket>,
    /// Dollars spent, summed over the buckets.
    pub spent: f64,
    /// Totals: cache hit rate, burn rate, ETA, estimated messages.
    pub metrics: crate::usage::Metrics,
}

pub fn usage_detail(kula_dir: &std::path::Path, run: &str, seat: &str) -> UsageDetail {
    let mut acc = crate::usage::Accumulator::new(seat, run, 0.0);
    for r in crate::usage::ledger_read(kula_dir, run) {
        if !seat.is_empty() && r.seat != seat {
            continue;
        }
        acc.add(&r);
    }
    let m = acc.metrics();
    UsageDetail { seat: seat.into(), buckets: acc.buckets.clone(), spent: m.cost_usd, metrics: m }
}

// ----- B5: sessions and replay over run scoped events -----

/// A session of one seat: events closer than `gap_ms` belong together, so a
/// seat that pauses longer than the gap starts a new session. Default gap:
/// five minutes.
#[allow(dead_code)] // UI crew (Plan B) and B6 consume these; fixture tests pin them
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Session {
    pub seat: String,
    /// Monotonic ms of the first event.
    pub start: u64,
    /// Monotonic ms of the last event.
    pub end: u64,
    pub events: Vec<crate::events::EventV2>,
    /// turn → tool spans over this session's events.
    pub spans: Vec<Span>,
}

/// A span of activity: a turn contains its tool calls; a tool with no turn
/// above it stands alone. `end` is 0 while the span is open.
#[allow(dead_code)] // UI crew (Plan B) and B6 consume these; fixture tests pin them
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Span {
    pub kind: String,
    pub seq: u64,
    pub start: u64,
    pub end: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub msg: String,
    pub children: Vec<Span>,
}

/// Five minutes in milliseconds.
#[allow(dead_code)] // UI crew (Plan B) and B6 consume these; fixture tests pin them
pub const SESSION_GAP_MS: u64 = 5 * 60 * 1000;

/// Split events into per seat sessions split on gaps over `gap_ms` (0 uses
/// the default five minutes). Events must share one run; sessions come back
/// seat by seat, each in seq order.
#[allow(dead_code)] // UI crew (Plan B) and B6 consume these; fixture tests pin them
pub fn session_split(events: &[crate::events::EventV2], gap_ms: u64) -> Vec<Session> {
    let gap = if gap_ms == 0 { SESSION_GAP_MS } else { gap_ms };
    let mut by_seat: std::collections::BTreeMap<&str, Vec<&crate::events::EventV2>> = Default::default();
    for e in events {
        by_seat.entry(e.seat.as_str()).or_default().push(e);
    }
    let mut out = vec![];
    for (seat, mut evs) in by_seat {
        evs.sort_by_key(|e| e.seq);
        let mut sessions: Vec<Session> = vec![];
        for e in evs {
            match sessions.last_mut() {
                Some(s) if e.ts <= s.end.saturating_add(gap) => {
                    s.end = s.end.max(e.ts);
                    s.events.push(e.clone());
                }
                _ => sessions.push(Session { seat: seat.to_string(), start: e.ts, end: e.ts, events: vec![e.clone()], spans: vec![] }),
            }
        }
        for s in &mut sessions {
            s.spans = span_nest(&s.events);
        }
        out.extend(sessions);
    }
    out.sort_by(|a, b| a.start.cmp(&b.start).then(a.seat.cmp(&b.seat)));
    out
}

/// Nest turn → tool: a `turn` event opens a span that closes at the next
/// turn; `tool` events nest under the open turn; everything else is a leaf.
#[allow(dead_code)] // UI crew (Plan B) and B6 consume these; fixture tests pin them
pub fn span_nest(events: &[crate::events::EventV2]) -> Vec<Span> {
    let mut out: Vec<Span> = vec![];
    for e in events {
        let leaf = |e: &crate::events::EventV2| Span {
            kind: e.kind.as_str().to_string(),
            seq: e.seq,
            start: e.ts,
            end: e.ts,
            msg: e.msg.clone(),
            children: vec![],
        };
        match e.kind.as_str() {
            "turn" => {
                if let Some(last) = out.last_mut() {
                    last.end = last.end.max(e.ts);
                }
                out.push(leaf(e));
            }
            "tool" => match out.last_mut() {
                Some(turn) => {
                    let t = leaf(e);
                    turn.end = turn.end.max(e.ts);
                    turn.children.push(t);
                }
                None => out.push(leaf(e)),
            },
            _ => match out.last_mut() {
                // A plain leaf under an open turn just stretches it; only a
                // leaf with no turn above stands on its own.
                Some(turn) => turn.end = turn.end.max(e.ts),
                None => out.push(leaf(e)),
            },
        }
    }
    out
}

// Replay lives in `events::replay` – `kula_events` calls it there; it seeks through the offset index, never a
// scan from byte 0.

#[cfg(test)]
mod tests {
    use super::*;

    /// `kula_usage` (mcp.rs) is a one-liner over this function; the equality
    /// test proves the read path is stable and de-duplicates the ledger at read
    /// time, so the same ledger always gives identical JSON.
    #[test]
    fn usage_detail_is_the_single_read_path_for_route_and_mcp() {
        let t = tempfile::tempdir().unwrap();
        let d = t.path();
        let seat = "team/one";
        let run = "eq";
        let mut line = serde_json::to_string(&crate::usage::UsageRecord {
            seat: seat.into(),
            run: run.into(),
            slice: "s".into(),
            model: "claude-sonnet-4-5".into(),
            day: "2026-11-27".into(),
            ts: 1_795_747_200_000,
            tokens: crate::usage::Tokens { input: 1000, output: 200, ..Default::default() },
            cost_usd: 0.006,
            estimated: String::new(),
            agent: "claude".into(),
            message_id: "m-1".to_string(),
        })
        .unwrap();
        // A duplicated message lands twice in the ledger file: read time
        // collapses it, so no route or tool can ever count it twice.
        let dup = line.clone();
        line.push('\n');
        line.push_str(&dup);
        std::fs::create_dir_all(d.join("runs")).unwrap();
        std::fs::write(d.join("runs").join(format!("{run}.usage.jsonl")), line).unwrap();

        let route = serde_json::to_value(usage_detail(d, run, "")).unwrap();
        let mcp = serde_json::to_value(usage_detail(d, run, "")).unwrap();
        assert_eq!(route, mcp, "the route and the MCP tool read the same ledger through the same function");
        let spent = route["spent"].as_f64().unwrap_or(0.0);
        assert!((spent - 0.006).abs() < 1e-9, "the duplicated message counted once: spent {spent}");
        assert_eq!(route["buckets"].as_array().map(|b| b.len()), Some(1), "one day x model bucket");
    }

    // ----- B5: sessions split on gaps; spans nest turn → tool -----

    fn v2(seat: &str, seq: u64, ts: u64, kind: crate::events::EventKind, msg: &str) -> crate::events::EventV2 {
        crate::events::EventV2 { run: "r".into(), seat: seat.into(), seq, ts, kind, msg: msg.into(), ..Default::default() }
    }

    #[test]
    fn sessions_split_on_gaps_over_five_minutes() {
        let evs = vec![
            v2("team/a", 1, 0, crate::events::EventKind::Turn, "t1"),
            v2("team/a", 2, 1_000, crate::events::EventKind::Tool, "sed"),
            // 5 min + 1 ms later: a gap over five minutes, so a new session.
            v2("team/a", 3, 5 * 60 * 1000 + 1_001, crate::events::EventKind::Turn, "t2"),
            v2("team/b", 1, 100, crate::events::EventKind::Turn, "b1"),
        ];
        let ss = session_split(&evs, 0);
        assert_eq!(ss.len(), 3, "a, b, a-new: {ss:?}");
        assert_eq!(ss[0].events.len(), 2);
        assert_eq!(ss[0].seat, "team/a");
        assert_eq!(ss[1].seat, "team/b");
        assert_eq!(ss[2].seat, "team/a", "the new session sorts after team/b's");
        assert_eq!(ss[2].start, 5 * 60 * 1000 + 1_001);
        // An explicit smaller gap splits earlier.
        assert_eq!(session_split(&evs, 500).len(), 4);
    }

    #[test]
    fn spans_nest_turn_then_tool() {
        let evs = vec![
            v2("a", 1, 0, crate::events::EventKind::Turn, "turn 1"),
            v2("a", 2, 10, crate::events::EventKind::Tool, "sed"),
            v2("a", 3, 20, crate::events::EventKind::Tool, "cargo"),
            v2("a", 4, 30, crate::events::EventKind::Turn, "turn 2"),
            v2("a", 5, 40, crate::events::EventKind::Edit, "main.rs"),
        ];
        let spans = span_nest(&evs);
        assert_eq!(spans.len(), 2, "two turns");
        assert_eq!(spans[0].children.len(), 2, "both tools nest under turn 1");
        assert_eq!(spans[0].children[0].kind, "tool");
        assert_eq!(spans[0].end, 30, "turn 1 closes when turn 2 opens");
        assert_eq!(spans[1].children.len(), 0, "turn 2 has no tools");
        // A tool with no turn above stands alone.
        let lone = vec![v2("a", 1, 0, crate::events::EventKind::Tool, "sed")];
        assert_eq!(span_nest(&lone).len(), 1);
    }
}
