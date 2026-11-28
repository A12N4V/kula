// Typed client for the local `kula view` API.

const token =
  document.querySelector<HTMLMetaElement>('meta[name="kula-token"]')?.content ??
  (import.meta.env.VITE_KULA_TOKEN as string | undefined) ??
  "dev";

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { "x-kula-token": token, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data as T;
}

export const get = <T>(path: string) => req<T>("GET", path);

/** One line of the team's event log (P3.17). */
export type KulaEvent = {
  seq: number; ts: number;
  kind: "team_start" | "team_stop" | "refused" | "handoff" | "slice" | "verdict" | string;
  team?: string; agent?: string; from?: string; plan?: string; slice?: string; path?: string; verdict?: string; msg?: string; run?: string; usage?: Usage;
};

/** Tail the event log as server sent events over fetch (EventSource cannot carry the token). Resolves when the stream ends. */
export async function streamEvents(since: number, onEvent: (e: KulaEvent) => void, signal: AbortSignal): Promise<void> {
  const res = await fetch(`/api/agents/events?since=${since}`, { headers: { "x-kula-token": token, accept: "text/event-stream" }, signal });
  if (!res.ok || !res.body || !(res.headers.get("content-type") ?? "").includes("text/event-stream")) throw new Error(res.statusText || "no stream");
  const rd = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await rd.read();
    if (done) return;
    buf += value;
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      if (data) try { onEvent(JSON.parse(data)); } catch { /* a torn line */ }
    }
  }
}
export const post = <T>(path: string, body: unknown = {}) => req<T>("POST", path, body);
const q = (o: Record<string, string | number | undefined>) =>
  new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined) as [string, string][]).toString();

export interface Node {
  id: number;
  kind: "file" | "function" | "method" | "class" | "interface" | "package";
  name: string;
  path: string;
  lang: string;
  start_line: number;
  end_line: number;
  parent: number | null;
  community: number;
}
export interface Edge { src: number; dst: number; kind: string; weight: number }
/** A node outside an isolated slice that touches it (src/isolate.rs). */
export interface Peer { node: Node; kinds: string[]; edges: number; inside: number[] }
/** A slice of the graph and its boundary: `kula graph isolate`. */
export interface Slice {
  selectors: string[]; nodes: Node[]; edges: Edge[]; boundary: Edge[]; inbound: Peer[]; outbound: Peer[]; files: string[]; clusters: string[];
  counts: { nodes: number; files: number; internal: number; inbound_edges: number; inbound: number; outbound_edges: number; outbound: number };
}
/** A named scope in kula.toml ([[scope]]); workflows use it as `@name`. */
export interface Scope { name: string; about?: string; select: string[]; hops?: number; paths: string[] }
export interface Community { id: number; label: string; size: number }
export interface GraphData { nodes: Node[]; edges: Edge[]; communities: Community[]; truncated: boolean; churn?: Record<string, number> }
export interface RepoInfo {
  name: string; root: string; branch: string; head: string | null; indexed_head: string | null;
  index: "current" | "stale" | "missing"; user: string; remotes: string[]; version: string;
  stats: { files: number; parsed: number; symbols: number; edges: number; communities: number; millis: number } | null;
}
export interface Note { id: number; target: string; body: string; author: string; created: number; updated: number; kind?: "memory"; anchor?: string }
/** How far agents may go with a file or symbol (src/guard.rs). */
export type GuardLevel = "open" | "review" | "scope" | "locked" | "hidden";
export interface Verdict { level: GuardLevel; reason: string; rule: string }
/** An agent memory as recalled (src/memory.rs): stale when its code changed since. */
export interface Memory { id: number; target: string; body: string; author: string; created: number; stale: boolean; via: string }
export interface Task { title: string; scope: string[]; started: number; by: string; workflow?: string }
export interface GuardRule { level: GuardLevel; paths: string[]; symbols: string[]; reason: string }
export interface AgentsInfo {
  rules: GuardRule[]; task: Task | null; files: { path: string; verdict: Verdict }[]; levels: Record<string, GuardLevel>;
  memories: Memory[]; secrets_hidden: boolean; memory_enabled: boolean; default_agent?: string; mcp_registered: boolean; hook_installed: boolean; kula_toml: boolean;
  workflows: Workflow[]; workflow: Workflow | null; workflow_rules: GuardRule[]; raw_rules: RawRule[]; docs_list: string[];
  connections: Connection[]; docs: AgentDoc[]; suggestions: Suggestion[];
  teams: Team[]; team: { name: string; started: number; by: string } | null; research: ResearchRun[];
  git_hooks: [string, boolean][]; ci: string | null;
  research_scope: Record<string, { files: string[]; count: number; fenced: number }>;
  skills?: Skill[]; skill_strays?: SkillStray[]; stack?: string[];
  guard_warnings?: string[]; seat_overlaps?: Overlap[]; layout?: Record<string, [number, number]>;
}
/** Two scoped seats in one team that may both write the same files (src/guard.rs). */
export interface Overlap { team: string; a: string; b: string; count: number; paths: string[] }
/** Every rule that applies to a path or symbol, and the one that decides (`kula guard explain`). */
export interface Explain { path: string; symbol?: string; verdict: Verdict; hits: Verdict[] }
/** Per seat fences, folded into the seat's guards (kula.toml [team.members.fence]). */
export interface SeatFence { lock?: string[]; hide?: string[]; review?: string[] }
/** One step of an ordered execution flow (src/graph/flowmap.rs). */
export interface FlowStep { id: number; name: string; kind: string; path: string; line: number; site: number; depth: number; branch?: "if" | "loop" | "match" | "try"; conf: string }
export interface FlowPath { id: string; entry: Node; kind: "route" | "main" | "test" | "entry"; route?: string; domain: number; steps: FlowStep[]; files: string[] }
export interface FlowDomain { id: number; label: string; flows: number; files: string[] }
export interface FlowMap { domains: FlowDomain[]; flows: FlowPath[] }
/** A parameter or class field inside a symbol (src/graph/inner.rs). */
export interface InnerVar { name: string; line: number }
/** A local and the lines it is read on inside its symbol. */
export interface InnerLocal { name: string; line: number; uses: number[] }
/** Params, locals and fields of one symbol, asked for by graph node id. */
export interface InnerSymbol { id: number; params: InnerVar[]; locals: InnerLocal[]; fields: InnerVar[] }
export interface Inner { symbols: InnerSymbol[] }
/** A run's ledger (src/launch.rs): one file per run under .kula/runs. */
export interface Usage { tokens_in: number; tokens_out: number; cost_usd: number; turns: number; duration_ms: number; model?: string }
export interface SeatRun { slice: string; seat?: string; agent: string; model?: string; usage: Usage; duration_ms: number; files: number; added: number; removed: number; refusals: number; attempts: number; verdict: string; tests: boolean | null; score: number; paths?: string[]; commit?: string; note?: string }
export interface Weights { gate: number; tests: number; refusals: number; retries: number; cost: number; duration: number }
/** One experiment of a research run, as the ledger keeps it. */
export interface Point { n: number; value: number | null; best: number; verdict: "kept" | "reverted" | "rejected" | string }
export interface ResearchLine { workflow: string; metric: string; goal: "min" | "max" | string; budget: number; branch: string; baseline: number; best: number; gain: number; points: Point[] }
export interface Run { id: string; plan: string; team?: string; goal: string; trigger: string; started: number; ended: number; base: string; head: string; state: "passed" | "partial" | "failed" | string; seats: SeatRun[]; handoffs: { from: string; to: string }[]; usage: Usage; score: number; weights: Weights | null; research?: ResearchLine | null }
export interface RunSummary { id: string; plan: string; team: string; goal: string; trigger: string; started: number; ended: number; state: string; score: number; usage: Usage; seats: number; passed: number; refusals: number; files: number }
export interface CurrentRun { id: string; plan: string; team: string; started: number; last: number; slices: number; passed: number; attempts: number; usage: Usage }
export interface Trend { kind: "seat" | "agent" | "team"; key: string; runs: number; score: number; scores: number[]; tokens: number; cost_usd: number; refusal_rate: number; pass_rate: number }
export interface Synopsis { headline: string; lines: string[] }
export interface ChangeTouch { path: string; run: string; slice: string; seat: string; commit: string; ended: number }
export interface ChangeSection { domain: number | null; label: string; flows: { id: string; label: string }[]; changes: ChangeTouch[] }
export interface RunsInfo { runs: RunSummary[]; current: CurrentRun[]; trends: Trend[]; weights: Weights }
export interface DeployOpts { team: string; goal: string; flows: string[]; budget?: number | null }
export interface Deployed { plan: string; slices: number; path: string }
export interface ScheduleInfo { key: string; name?: string; team: string; goal: string; cron?: string; on?: string; budget?: number; flows?: string[]; paused: boolean; last: number | null; next: number | null; run: string; error: string }
export interface RunDetail { synopsis: Synopsis; changelog: ChangeSection[]; run: Run }
/** An autoresearch loop's settings ([workflow.research]). */
export interface Research { metric: string; goal: "min" | "max" | ""; budget?: number; timeout?: number; icon?: string }
export interface Experiment { n: number; hypothesis: string; value: number | null; best_before: number | null; kept: boolean; commit?: string; files: string[]; by: string; at: number; note?: string }
/** A run of an autoresearch workflow (src/research.rs). */
export interface ResearchRun {
  workflow: string; metric: string; goal: string; budget: number; branch: string; base: string;
  baseline: number; best: number; best_commit?: string; started: number; by: string; active: boolean; experiments: Experiment[];
}
/** A team (kula.toml [[team]]): each agent in its own workflow. */
export interface Team {
  name: string; about?: string; prompt?: string; under?: string; color?: string; category?: string; test?: string;
  members: Member[];
}
/** A seat in a team: one agent with its own workflow, scope, setup and fences. */
export interface Member {
  name?: string; agent: string; model?: string; workflow?: string; scope?: string[]; role?: string; prompt?: string; reports_to?: string; hands_off?: string[];
  color?: string; tags?: string[]; skills?: string[]; mcp?: string[]; memory?: string; fence?: SeatFence;
}
/** A work mode (src/workflow.rs): its own fences, scope, steps, docs and memory policy. */
export interface Workflow {
  name: string; about?: string; scope?: string[]; lock?: string[]; hide?: string[]; review?: string[];
  memory?: "write" | "read" | "off" | ""; steps?: string[]; docs?: string[]; builtin?: boolean; research?: Research | null; prompt?: string;
}
/** A guard rule as written in kula.toml. */
export interface RawRule { paths?: string[]; symbols?: string[]; level: "locked" | "hidden" | "review"; reason?: string }
export interface Connection { id: string; name: string; docs: string; workflows: string[]; mcp: boolean; hook: boolean; files: string[] }
export interface AgentDoc { path: string; readers: string; exists: boolean; bytes: number; synced: boolean; current: boolean }
export interface Suggestion { id: number; kind: "guard" | "workflow"; guard?: RawRule; workflow?: Workflow; why: string; by: string; created: number }
export type AgentAction = "task_start" | "task_done" | "remember" | "confirm" | "forget" | "memory_edit" | "memory_stale" | "guards_save" | "workflows_save"
  | "settings_save" | "doc_read" | "doc_save" | "docs_sync" | "brief" | "connect" | "suggestion_accept" | "suggestion_dismiss" | "preview"
  | "teams_save" | "teams_preview" | "team_prompt" | "team_start" | "team_stop" | "research_start" | "research_stop" | "workflow_install" | "hooks_install"
  | "workflow_rename" | "skill_save" | "skill_delete" | "skills_sync" | "skill_adopt" | "territories" | "recall" | "explain" | "layout_save";
/** A fence as it falls on a whole area: the most common level, and whether others share it. */
export interface AreaFence { level: GuardLevel; mixed: boolean }
/** A top level region of the repository on the canvas (P3.16). */
export interface Territory { path: string; files: number; base: AreaFence; workflows: Record<string, AreaFence> }
/** A shared skill (src/skills.rs): one source in .agents/skills, a copy per agent. */
export type SkillState = "synced" | "differs" | "missing" | "native";
export interface Skill { name: string; description: string; body: string; files: string[]; targets: Record<string, SkillState> }
export interface SkillStray { agent: string; name: string; path: string; description: string }
export type SparqlValue = string | number | boolean;
export interface SparqlResult { vars?: string[]; rows?: Record<string, SparqlValue>[]; truncated?: boolean; boolean?: boolean; triples?: [SparqlValue, SparqlValue, SparqlValue][]; millis?: number }
export interface Context {
  node: Node; community: string | null; callers: Node[]; callees: Node[]; children: Node[];
  imports: Node[]; imported_by: Node[]; container: Node | null; snippet: string; notes: Note[];
  guard?: Verdict; memories?: Memory[];
}
export interface ImpactHit { node: Node; depth: number; via: number | null }
export interface Impact { root: Node; direction: string; hits: ImpactHit[]; files: number; communities: string[]; risk: string }
export interface FileStatus { path: string; orig: string | null; index: string; worktree: string; staged: boolean; unstaged: boolean; untracked: boolean }
export interface Commit { sha: string; short: string; parents: string[]; author: string; email: string; time: number; refs: string[]; subject: string }
/** A git operation in progress (src/server.rs op_state). */
export type GitOp = "merge" | "rebase" | "cherry_pick" | "revert";
/** Porcelain codes that mean a path is unmerged. */
export const isConflict = (f: FileStatus) => f.index === "U" || f.worktree === "U" || (f.index === "A" && f.worktree === "A") || (f.index === "D" && f.worktree === "D");
export interface Branch { name: string; remote: boolean; sha: string; time: number; upstream: string; track: string; current: boolean; subject: string }
export interface Comment { author: string; body: string; at: number; edited?: number }
export interface IssueEvent { by: string; at: number; what: string }
export type Priority = "" | "urgent" | "high" | "medium" | "low";
export interface Issue {
  id: number; title: string; body: string; status: string; labels: string[]; anchors: string[]; author: string; created: number; comments: Comment[];
  assignees?: string[]; milestone?: string; priority?: Priority; reason?: string; links?: string[]; locked?: boolean; pinned?: boolean; template?: string; updated?: number; events?: IssueEvent[];
}
export interface IssueTemplate { name: string; about: string; title: string; body: string; labels: string[]; assignees: string[]; priority: Priority }
export interface LabelDef { name: string; color: string; description: string }
export interface Milestone { name: string; description: string; due?: number; state: "open" | "closed" }
export interface IssueConfig { templates: IssueTemplate[]; labels: LabelDef[]; milestones: Milestone[]; people: string[] }
export interface IssuePatch {
  title?: string; body?: string; status?: string; reason?: string; labels?: string[]; add_labels?: string[]; remove_labels?: string[];
  assignees?: string[]; add_assignees?: string[]; remove_assignees?: string[]; milestone?: string; priority?: Priority; anchors?: string[]; links?: string[]; locked?: boolean; pinned?: boolean;
}
export type IssueDraft = { title: string; body?: string; labels?: string[]; anchors?: string[]; assignees?: string[]; milestone?: string; priority?: Priority; links?: string[]; template?: string };
export interface Proposal { id: number; title: string; body: string; base: string; head: string; status: string; author: string; created: number; comments: Comment[]; merged_sha: string | null }
export interface Meta { issues: Issue[]; proposals: Proposal[]; notes: Note[]; issue_config?: IssueConfig }
export interface Compare {
  base: string; head: string; ahead: number; behind: number; commits: Commit[];
  files: { status: string; path: string; symbols: Node[] }[];
  touched: number; affected: ImpactHit[]; communities: string[]; risk: string;
}
export interface Flow { entry: Node; steps: ImpactHit[]; reach: number }
export type DiffStatus = "added" | "removed" | "modified" | "same";
export interface DiffNode { id: number; status: DiffStatus; kind: Node["kind"]; name: string; path: string; start_line: number; community: number; container: string | null }
export interface DiffEdge { src: number; dst: number; kind: string; status: DiffStatus }
export interface GraphDiff {
  base: string; head: string; nodes: DiffNode[]; edges: DiffEdge[]; communities: Community[]; focused: boolean;
  summary: { added: number; removed: number; modified: number; same: number; edges_added: number; edges_removed: number; files_touched: number };
}
export interface SymbolHistory { commits: { sha: string; short: string; author: string; time: number; subject: string }[]; owners: [string, number][] }
export interface Hotspot { path: string; churn: number; symbols: number; degree: number; score: number }
export interface BranchRow { name: string; current: boolean; time: number; subject: string; ahead: number; behind: number; upstream: string; track: string }
export interface Overview {
  default_branch: string; branches: BranchRow[]; issues: Issue[]; issues_open: number; notes: number; hotspots: Hotspot[]; recent: Commit[]; changes: number;
  proposals: { proposal: Proposal; risk: string; touched?: number; affected?: number; ahead?: number; behind?: number; files?: number }[];
}

/** The stored index build, as the server reports it while it runs. */
export interface IndexProgress { active: boolean; phase: "idle" | "walk" | "parse" | "link" | "cluster" | "write"; done: number; total: number; elapsed_ms: number }

/** A located symbol in an agent answer (src/agent.rs Ref). */
export interface AgentRef { name: string; path: string; line: number; detail?: string }
/** Before editing a symbol (src/agent.rs pre_edit). */
export interface PreEdit { symbol: Node; risk: string; dependents: number; files: number; direct_callers: string[]; tests: string[]; co_changes: [string, number][]; notes: string[]; advice: string[]; direct_caller_refs: AgentRef[]; test_refs: AgentRef[]; guard: Verdict; memories: Memory[] }
/** The working tree's graph against HEAD (src/agent.rs verify_edit). */
export interface Verify {
  summary: { added: number; removed: number; modified: number; same: number; edges_added: number; edges_removed: number; files_touched: number };
  changed: string[]; dangling: string[]; recheck: string[]; ok: boolean;
  changed_refs: AgentRef[]; dangling_refs: AgentRef[]; recheck_refs: AgentRef[];
  guard_violations: [string, Verdict][];
}

export const api = {
  repo: () => get<RepoInfo>("/api/repo"),
  reindex: () => post("/api/index"),
  progress: () => get<IndexProgress>("/api/index/progress"),
  verify: () => get<Verify>("/api/agent/verify"),
  preEdit: (id: number) => get<PreEdit>(`/api/agent/pre_edit/${id}`),
  graph: (level = "symbol") => get<GraphData>(`/api/graph?${q({ level })}`),
  search: (s: string) => get<Node[]>(`/api/search?${q({ q: s })}`),
  near: (path: string) => get<{ file: Node | null; symbols: Node[]; siblings: Node[] }>(`/api/near?${q({ path })}`),
  symbol: (id: number) => get<Context>(`/api/symbol/${id}`),
  impact: (id: number, dir = "up", depth = 3) => get<Impact>(`/api/impact/${id}?${q({ dir, depth })}`),
  flows: () => get<Flow[]>("/api/flows"),
  isolate: (select: string[], hops = 1) => post<Slice>("/api/isolate", { select, hops }),
  scopes: () => get<Scope[]>("/api/scopes"),
  scopeSave: (name: string, select: string[], hops = 1, about = "") => post<Scope>("/api/scopes/save", { name, select, hops, about }),
  scopeForget: (name: string) => post<{ removed: boolean }>("/api/scopes/forget", { name }),
  file: (path: string) => get<{ path: string; content: string }>(`/api/file?${q({ path })}`),
  compare: (base: string, head?: string) => get<Compare>(`/api/compare?${q({ base, head })}`),
  status: () => get<{ branch: string; files: FileStatus[]; state?: GitOp | null }>("/api/git/status"),
  langs: () => get<{ detected: LangRow[]; installed: string[]; available: number }>("/api/langs"),
  langsAdd: (ids: string[]) => post<{ installed: string[] }>("/api/langs/add", { ids }),
  clean: () => get<{ policy: { after_min: number }; size_bytes: number }>("/api/clean"),
  setClean: (after_min: number) => post<{ after_min: number }>("/api/clean", { after_min }),
  cleanNow: () => post<{ runs_removed: number; temp_removed: number; freed_bytes: number; size_bytes: number }>("/api/clean/now"),
  log: (limit = 300, rev?: string) => get<Commit[]>(`/api/git/log?${q(rev ? { limit, rev } : { limit })}`),
  branches: () => get<{ branches: Branch[]; tags: string[]; stashes: string[] }>("/api/git/branches"),
  diff: (path?: string, staged = false) => get<{ diff: string }>(`/api/git/diff?${q({ path, staged: staged ? "1" : undefined })}`),
  show: (sha: string) => get<{ show: string }>(`/api/git/show/${sha}`),
  git: (action: string, body: Record<string, unknown> = {}) => post<{ ok: boolean; output: string }>(`/api/git/${action}`, body),
  exec: (args: string[]) => post<{ code: number; stdout: string; stderr: string }>("/api/git/exec", { args }),
  kula: (args: string[]) => post<{ code: number; stdout: string; stderr: string }>("/api/git/kula", { args }),
  meta: () => get<Meta>("/api/meta"),
  graphDiff: (base: string, head?: string, focus?: "changed" | "all") => get<GraphDiff>(`/api/graphdiff?${q({ base, head, focus })}`),
  history: (id: number) => get<SymbolHistory>(`/api/history/${id}`),
  overview: () => get<Overview>("/api/overview"),
  agents: () => get<AgentsInfo>("/api/agents"),
  flowmap: (limit = 60) => get<FlowMap>(`/api/flowmap?${q({ limit })}`),
  mapInner: (ids: number[]) => get<Inner>(`/api/map/inner?${q({ ids: ids.join(",") })}`),
  runs: () => get<RunsInfo>("/api/runs"),
  run: (id: string) => get<RunDetail>(`/api/runs/${encodeURIComponent(id)}`),
  deploy: (o: DeployOpts) => post<Deployed>("/api/deploy", o),
  schedules: () => get<{ schedules: ScheduleInfo[] }>("/api/schedules"),
  schedulePause: (key: string, paused: boolean) => post<{ ok: boolean }>(`/api/schedules/${encodeURIComponent(key)}/pause`, { paused }),
  changelog: (since = 0) => get<{ since: number; sections: ChangeSection[] }>(`/api/changelog?${q({ since })}`),
  agentEvents: (since: number) => get<{ events: KulaEvent[]; now: number }>(`/api/agents/events?poll=1&since=${since}`),
  agentAction: <T = unknown>(action: AgentAction, body: Record<string, unknown> = {}) =>
    post<T>(`/api/agents/${action}`, body),
  sparql: (query: string, limit = 500) => post<SparqlResult>("/api/kg/sparql", { query, limit }),
  kgExport: (format: "ttl" | "nt" | "jsonld" | "rdfxml") => get<{ format: string; text: string }>(`/api/kg/export?${q({ format })}`),
  kgExamples: () => get<{ examples: { title: string; query: string }[]; vocabulary: { term: string; kind: string; doc: string }[]; prefixes: { prefix: string; iri: string }[] }>("/api/kg/examples"),
  issueCreate: (d: IssueDraft) => post<Issue>("/api/issues/create", d),
  issuePatch: (ids: number[], patch: IssuePatch) => post<Issue[]>("/api/issues/patch", { ids, patch }),
  issueComment: (id: number, index: number, body: string | null) => post<Issue>("/api/issues/comment", { id, index, body }),
  issueDelete: (ids: number[]) => post<{ deleted: number }>("/api/issues/delete", { ids }),
  issueConfig: (config: IssueConfig, renames: [string, string, string][] = []) => post<IssueConfig>("/api/issues/config", { config, renames }),
  metaAction: <T = unknown>(kind: "issues" | "proposals" | "notes", action: string | number, body: Record<string, unknown>) =>
    post<T>(`/api/meta/${kind}/${action}`, body),

  // K2 · unified agent config: skills, rules, MCP, memory layers
  configMatrix: () => get<ConfigMatrix>("/api/agent/config_matrix"),
  skillDetail: (name: string) => get<SkillDetail>(`/api/agent/skill_detail?${q({ name })}`),
  skillDiff: (name: string, agent: string) => get<SkillDiff>(`/api/agent/skill_diff?${q({ name, agent })}`),
  memoryLayers: () => get<MemoryLayer[]>("/api/agent/memory_layers"),
  mcpSync: (name: string) => post<{ written: string[] }>("/api/agent/mcp_sync", { name }),
};

// K2 types, derived from what each agent already reads (src/agent_config.rs).
/** One agent's MCP config file against the shared source in .agents/mcp.json. */
export interface McpAgentRow { agent: string; path: string; exists: boolean; servers: string[]; differs: string[]; missing: string[] }
/** A rules file one agent reads: CLAUDE.md, GEMINI.md, AGENTS.md or .cursor/rules. */
export interface RuleFile { agent: string; path: string; exists: boolean; bytes: number }
export interface ConfigMatrix { source: { path: string; exists: boolean; servers: string[] }; agents: McpAgentRow[]; rules: RuleFile[] }
/** Which workflows and teams mention a skill, from the text they already carry. */
export interface SkillUsage { workflows: string[]; teams: string[]; seats: string[] }
export interface SkillDetail { skill: Skill; usage: SkillUsage }
export interface SkillDiff { name: string; agent: string; diff: string | null }
/** A memory with its layer derived at read time: scope and provenance. */
export interface MemoryLayer extends Memory { scope: "task" | "workflow" | "repo"; scope_name: string; agent: string; commit: string; symbol: string | null }

export function relTime(ts: number) {
  const d = Math.max(0, Date.now() / 1000 - ts);
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  if (d < 86400 * 30) return `${Math.floor(d / 86400)}d ago`;
  return new Date(ts * 1000).toLocaleDateString();
}

// Cluster colours share the graph palette (see colors.ts).
export { hue as colorFor } from "./colors";

export type LangRow = { id: string; name: string; files: number; indexed: boolean; builtin: boolean; tier: string };

// Git overview: every worktree and branch at once (src/git overview route).
export interface Worktree { name: string; path: string; branch: string; head: string; main: boolean; current: boolean; detached: boolean; bare: boolean; locked: boolean; prunable: boolean; dirty: number }
export interface OverviewBranch extends Branch { ahead: number; behind: number; merged: boolean; worktree?: string | null }
export interface GitOverview { base: string; local: number; remote: number; dirty: number; stale: number; worktrees: Worktree[]; branches: OverviewBranch[] }

// kulastore: agent memory, skills and config kept on their own git ref.
export interface StoreSummary { head?: string | null; worktree: string; sections: Record<string, number>; changed: number; commits: number }
export interface StoreEntry { path: string; section: string; state: string; live?: string | null; restorable: boolean }
export interface StoreCommit { sha: string; time: number; subject: string; files: number }
export interface StoreReq { sections?: string[]; paths?: string[]; message?: string; rev?: string; overwrite?: boolean; remote?: string }

// Extensions: skills, prompts and MCP servers from web catalogs and our store.
export type ExtKind = "skill" | "prompt" | "mcp" | string;
export type ExtInstall =
  | { type: "mcp"; command?: string; args?: string[]; url?: string; env?: string[] }
  | { type: "git"; repo: string; path?: string }
  | { type: "text"; body: string }
  | { type: "store"; path: string };
export interface ExtEntry { id: string; kind: ExtKind; name: string; description: string; source: string; version: string; author: string; homepage: string; install: ExtInstall }
export interface ExtPage { entries: ExtEntry[]; next?: string | null; total?: number | null }
export interface ExtSource { id: string; kind: string; url: string; label: string; builtin: boolean }
export interface ExtInstalled { id: string; kind: ExtKind; name: string; source: string; version: string; at: number; needs: string[] }
export interface ExtDraft { kind: ExtKind; name: string; description: string; body: string; version: string; command: string; args: string[]; url: string; env: string[] }
export interface ExtReq { entry?: ExtEntry; draft?: ExtDraft; kind?: string; name?: string; spec?: string; label?: string; id?: string; overwrite?: boolean }

export const hub = {
  gitOverview: () => get<GitOverview>("/api/git/overview"),
  store: () => get<StoreSummary>("/api/store"),
  storeStatus: () => get<{ entries: StoreEntry[] }>("/api/store/status"),
  storeLog: (limit = 30) => get<{ log: StoreCommit[] }>(`/api/store/log?${q({ limit })}`),
  storeShow: (path: string, rev?: string) => get<{ path: string; text: string }>(`/api/store/show?${q({ path, rev })}`),
  storeAction: <T = unknown>(action: "snapshot" | "restore" | "push" | "pull", body: StoreReq = {}) => post<T>(`/api/store/${action}`, body),
  extSources: () => get<{ sources: ExtSource[] }>("/api/extensions/sources"),
  extBrowse: (source: string, query = "", kind = "", cursor = "") =>
    get<ExtPage>(`/api/extensions/browse?${q({ source, q: query || undefined, kind: kind || undefined, cursor: cursor || undefined })}`),
  extInstalled: () => get<{ installed: ExtInstalled[] }>("/api/extensions/installed"),
  extAction: <T = unknown>(action: "install" | "uninstall" | "publish" | "unpublish" | "add-source" | "remove-source", body: ExtReq) =>
    post<T>(`/api/extensions/${action}`, body),
};
