//! N1: variables inside a symbol. For a function or method: parameters and
//! locals (let / const / var / `:=` / assignment targets, declaration order,
//! shadowing kept as separate entries); for a class or interface: fields.
//! Extracted with tree-sitter over the symbol's byte range, one parse per
//! file, cached by (file blob oid, symbol span).

use crate::cache::{blob_oids, content_oid};
use crate::store::Store;
use anyhow::Result;
use serde::Serialize;
use std::collections::HashMap;
use tree_sitter::{Node as TsNode, Parser};

/// A parameter or a class field.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Var {
    pub name: String,
    pub line: i64,
}

/// A local: the name and every line it is read on inside the symbol.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Local {
    pub name: String,
    pub line: i64,
    pub uses: Vec<i64>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct SymbolInner {
    pub id: i64,
    pub params: Vec<Var>,
    pub locals: Vec<Local>,
    pub fields: Vec<Var>,
}

#[derive(Serialize, Clone, Debug)]
pub struct Inner {
    pub symbols: Vec<SymbolInner>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Decl {
    Param,
    /// A new binding: let / const / var / := / a first assignment target.
    Local,
    /// The left side of a plain assignment; recorded only if the name is new.
    Assign,
    Field,
}

/// Extract from a source string, 1-based inclusive line range. Exposed for
/// the per-language unit tests; `inner` is the store-backed entry.
pub fn inner_from_source(lang: &str, src: &str, start_line: i64, end_line: i64) -> Option<SymbolInner> {
    let l = crate::index::langs::get(lang)?;
    let mut parser = Parser::new();
    parser.set_language(&l.language).ok()?;
    let tree = parser.parse(src, None)?;
    let bytes = src.as_bytes();
    let start = line_start(bytes, start_line)?;
    let end = line_end(bytes, end_line);
    let mut syms = Syms::default();
    walk(&tree.root_node(), bytes, start, end, &mut syms);
    Some(build(0, syms))
}

#[derive(Default)]
struct Syms {
    params: Vec<(String, i64)>,
    locals: Vec<(String, i64)>,
    fields: Vec<(String, i64)>,
    uses: Vec<(String, i64)>,
}

impl Syms {
    fn push(&mut self, d: Decl, name: String, line: i64) {
        match d {
            Decl::Param => self.params.push((name, line)),
            Decl::Local => self.locals.push((name, line)),
            Decl::Assign => {
                // Re-assigning an already-declared name adds no entry.
                let known = self.params.iter().any(|(n, _)| n == &name) || self.locals.iter().any(|(n, _)| n == &name);
                if !known {
                    self.locals.push((name, line));
                }
            }
            Decl::Field => self.fields.push((name, line)),
        }
    }
}

fn build(id: i64, s: Syms) -> SymbolInner {
    // Uses attach by name to every entry with that name, one entry per line
    // (a line that mentions the name three times yields one use line), sorted.
    // Declaration nodes never reach the use list, so no extra filtering is
    // needed.
    let mut locals: Vec<Local> = s
        .locals
        .iter()
        .map(|(name, line)| {
            let mut uses: Vec<i64> = s.uses.iter().filter(|(n, _)| n == name).map(|(_, l)| *l).collect();
            uses.sort_unstable();
            uses.dedup();
            Local { name: name.clone(), line: *line, uses }
        })
        .collect();
    locals.dedup_by(|a, b| a.name == b.name && a.line == b.line);
    SymbolInner {
        id,
        params: s.params.into_iter().map(|(name, line)| Var { name, line }).collect(),
        locals,
        fields: s.fields.into_iter().map(|(name, line)| Var { name, line }).collect(),
    }
}

/// The byte offset of the start of a 1-based line.
fn line_start(bytes: &[u8], line: i64) -> Option<usize> {
    if line <= 1 {
        return Some(0);
    }
    let mut at = 0usize;
    let mut seen = 1i64;
    while at < bytes.len() {
        if bytes[at] == b'\n' {
            seen += 1;
            if seen == line {
                return Some(at + 1);
            }
        }
        at += 1;
    }
    if seen == line - 1 {
        return Some(bytes.len());
    }
    None
}

/// End of a 1-based line (its newline, or the end of the file).
fn line_end(bytes: &[u8], line: i64) -> usize {
    line_start(bytes, line + 1).unwrap_or(bytes.len()).saturating_sub(1)
}

/// True if the node sits directly in a class body: the nearest enclosing
/// definition is a class, not a function (a method's locals are not fields).
fn in_class_body(node: &TsNode) -> bool {
    let mut cur = node.parent();
    while let Some(n) = cur {
        match n.kind() {
            "function_definition" | "function_item" | "lambda" => return false,
            "class_definition" | "class_declaration" | "class_item" => return true,
            _ => cur = n.parent(),
        }
    }
    false
}

/// Depth-first walk in source order, skipping subtrees outside the range.
fn walk(node: &TsNode, bytes: &[u8], start: usize, end: usize, out: &mut Syms) {
    let (ns, ne) = (node.start_byte(), node.end_byte());
    if ne <= start || ns >= end {
        return;
    }
    let kind = node.kind();
    if kind == "identifier" || kind == "field_identifier" || kind == "property_identifier" {
        let name = node.utf8_text(bytes).unwrap_or("").to_string();
        let parent = node.parent();
        let pk = parent.map(|p| p.kind()).unwrap_or("");
        let line = node.start_position().row as i64 + 1;
        let is_field = |p: Option<&TsNode>, f: &str| p.and_then(|p| p.child_by_field_name(f)).map(|c| c.id()) == Some(node.id());
        let in_left_list = |p: Option<&TsNode>| {
            p.and_then(|p| p.child_by_field_name("left"))
                .map(|l| l.id() == node.id() || l.children(&mut l.walk()).any(|ch| ch.id() == node.id()))
                .unwrap_or(false)
        };
        let gp = parent.as_ref().and_then(|p| p.parent()).map(|p| p.kind()).unwrap_or("");
        let decl = match (kind, pk) {
            ("identifier", "parameter") => Some(Decl::Param),
            ("identifier", "let_declaration") | ("identifier", "const_item")
                if is_field(parent.as_ref(), "pattern") || is_field(parent.as_ref(), "name") =>
            {
                Some(Decl::Local)
            }
            ("identifier", "formal_parameters") | ("identifier", "optional_parameter") => Some(Decl::Param),
            ("identifier", "required_parameter") if is_field(parent.as_ref(), "pattern") || is_field(parent.as_ref(), "name") => {
                Some(Decl::Param)
            }
            ("identifier", "variable_declarator") if is_field(parent.as_ref(), "name") => Some(Decl::Local),
            ("identifier", "assignment_expression") | ("identifier", "augmented_assignment") if is_field(parent.as_ref(), "left") => {
                Some(Decl::Assign)
            }
            ("identifier", "for_in_statement") if is_field(parent.as_ref(), "left") => Some(Decl::Local),
            ("identifier", "parameters") | ("identifier", "lambda_parameters") => Some(Decl::Param),
            ("identifier", "default_parameter") if is_field(parent.as_ref(), "name") => Some(Decl::Param),
            // Python. A class body assignment is a field; a method or module
            // level one is a first binding (Assign), which Syms keeps only if
            // the name is fresh.
            ("identifier", "assignment") | ("identifier", "augmented_assignment") if is_field(parent.as_ref(), "left") => {
                Some(if in_class_body(node) { Decl::Field } else { Decl::Assign })
            }
            ("identifier", "for_in_statement") | ("identifier", "for_in_clause") if is_field(parent.as_ref(), "left") => Some(Decl::Local),
            ("identifier", "parameter_declaration") | ("identifier", "variadic_parameter_declaration")
                if is_field(parent.as_ref(), "name") =>
            {
                Some(Decl::Param)
            }
            // Go. The left side of :=, = and for clauses is an expression_list,
            // so the identifier's grandparent is the statement.
            ("identifier", "expression_list") if in_left_list(parent.as_ref().and_then(|p| p.parent()).as_ref()) => match gp {
                "short_var_declaration" | "for_clause" => Some(Decl::Local),
                _ => Some(Decl::Assign),
            },
            ("field_identifier", "field_declaration") if is_field(parent.as_ref(), "name") || is_field(parent.as_ref(), "property") => {
                Some(Decl::Field)
            }
            ("property_identifier", "property_signature")
            | ("property_identifier", "field_definition")
            | ("property_identifier", "public_field_definition")
                if is_field(parent.as_ref(), "name") || is_field(parent.as_ref(), "property") =>
            {
                Some(Decl::Field)
            }
            _ => None,
        };
        if let Some(d) = decl {
            out.push(d, name, line);
            return;
        }
        // Not a declaration: a use, unless it sits in a type, import,
        // decorator or definition-name position. Field reads (`self.x`,
        // `obj.prop`) still count as uses of the field name.
        let excluded = match pk {
            "function_item"
            | "function_declaration"
            | "function_definition"
            | "method_definition"
            | "class_item"
            | "class_declaration"
            | "class_definition"
            | "abstract_class_declaration"
            | "struct_item"
            | "enum_item"
            | "trait_item"
            | "impl_item"
            | "interface_declaration"
            | "type_spec"
            | "type_declaration"
            | "mod_item"
            | "proc_macro_item"
                if is_field(parent.as_ref(), "name") =>
            {
                true
            }
            "scoped_identifier"
            | "scoped_type_identifiers"
            | "type_identifier"
            | "primitive_type"
            | "generic_type"
            | "reference_type"
            | "array_type"
            | "tuple_type"
            | "function_type"
            | "where_clause"
            | "dotted_name"
            | "alias"
            | "import_spec"
            | "import_clause"
            | "named_imports"
            | "import_specifier"
            | "namespace_import"
            | "decorator"
            | "qualified_type"
            | "type_annotation"
            | "required_parameter"
            | "optional_parameter"
            | "parameter"
            | "variadic_parameter_declaration"
            | "default_parameter"
            | "label_name"
            | "labeled_statement"
            | "use_declaration" => true,
            // Type positions in TS and Go (a struct field's type column).
            "field_declaration" | "property_signature" if is_field(parent.as_ref(), "type") => true,
            _ => false,
        };
        let field_read = (kind == "field_identifier" && (pk == "field_expression" || pk == "selector_expression"))
            || (kind == "property_identifier" && (pk == "member_expression" || pk == "subscript_expression"));
        if !excluded || field_read {
            out.uses.push((name, line));
        }
        return;
    }
    let mut c = node.walk();
    for ch in node.children(&mut c) {
        walk(&ch, bytes, start, end, out);
    }
}

/// Store-backed entry: resolve each id, group by file, parse each file once,
/// cache by (blob oid, symbol span). At most 200 ids per call.
pub fn inner(store: &Store, ids: &[i64]) -> Result<Inner> {
    if ids.len() > MAX_IDS {
        anyhow::bail!("{} ids requested, at most {} per call", ids.len(), MAX_IDS);
    }
    let mut files: HashMap<String, Vec<(i64, i64, i64)>> = HashMap::new(); // path → (id, start_line, end_line)
    for id in ids {
        let Some(n) = store.node(*id)? else { continue };
        files.entry(n.path.clone()).or_default().push((n.id, n.start_line, n.end_line));
    }
    let oids = blob_oids(&store.root);
    let mut symbols: Vec<SymbolInner> = Vec::new();
    let mut cache = INNER_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    for (path, spans) in files {
        let src = std::fs::read_to_string(store.root.join(&path)).unwrap_or_default();
        let Some(lang) = crate::index::langs::detect(&path) else { continue };
        let oid = oids.get(&path).cloned().unwrap_or_else(|| content_oid(&src));
        for (id, start_line, end_line) in spans {
            let key = (oid.clone(), lang, start_line as u32, end_line as u32);
            if let Some(hit) = cache.map.get(&key) {
                cache.hits.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                push(&mut symbols, id, hit);
                continue;
            }
            cache.misses.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let Some(si) = inner_from_source(lang, &src, start_line, end_line) else { continue };
            cache.map.insert(key, si.clone());
            push(&mut symbols, id, &si);
        }
    }
    Ok(Inner { symbols })
}

fn push(out: &mut Vec<SymbolInner>, id: i64, si: &SymbolInner) {
    out.push(SymbolInner { id, ..si.clone() });
}

pub const MAX_IDS: usize = 200;

type CacheKey = (String, &'static str, u32, u32);
static INNER_CACHE: std::sync::LazyLock<std::sync::Mutex<Cache>> = std::sync::LazyLock::new(|| std::sync::Mutex::new(Cache::new()));

struct Cache {
    map: HashMap<CacheKey, SymbolInner>,
    hits: std::sync::atomic::AtomicU64,
    misses: std::sync::atomic::AtomicU64,
}

impl Cache {
    fn new() -> Cache {
        Cache { map: HashMap::new(), hits: std::sync::atomic::AtomicU64::new(0), misses: std::sync::atomic::AtomicU64::new(0) }
    }
}

// ---------------------------------------------------------------------------
// Tests: per-language fixtures, order, shadowing, params vs locals, uses lines.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn src(lang: &str, code: &str, start: i64, end: i64) -> SymbolInner {
        inner_from_source(lang, code, start, end).unwrap_or_else(|| panic!("no inner for {lang}"))
    }

    #[test]
    fn rust_params_locals_shadowing_uses() {
        let code = "fn sample(a: i32, b: &str) -> i32 {\n    let total = a + 1;\n    let total = total * 2;\n    let unused = 3;\n    println!(\"{} {}\", b, total);\n    total\n}\n";
        let s = src("rust", code, 1, 7);
        assert_eq!(s.params, vec![Var { name: "a".into(), line: 1 }, Var { name: "b".into(), line: 1 }]);
        assert_eq!(s.locals.len(), 3);
        assert_eq!(s.locals[0].name, "total");
        assert_eq!(s.locals[0].line, 2);
        assert_eq!(s.locals[0].uses, vec![3, 5, 6]);
        assert_eq!(s.locals[1].name, "total");
        assert_eq!(s.locals[1].line, 3);
        assert_eq!(s.locals[1].uses, vec![3, 5, 6]);
        assert_eq!(s.locals[2].name, "unused");
        assert!(s.locals[2].uses.is_empty());
        assert!(s.fields.is_empty());
    }

    #[test]
    fn rust_uses_deduplicated_per_line() {
        // Line 3 mentions total three times; the use list carries line 3 once.
        let code = "fn sample() {\n    let total = 1;\n    println!(\"{} {} {}\", total, total, total);\n}\n";
        let s = src("rust", code, 1, 4);
        assert_eq!(s.locals[0].uses, vec![3]);
    }

    #[test]
    fn rust_assignment_targets_and_fields() {
        let code = "struct Card {\n    rank: u8,\n    suit: char,\n}\n\nfn flip(c: &mut Card) {\n    let old = c.rank;\n    c.rank = old + 1;\n}\n";
        let s = src("rust", code, 1, 4);
        assert_eq!(s.fields, vec![Var { name: "rank".into(), line: 2 }, Var { name: "suit".into(), line: 3 }]);
        let f = src("rust", code, 6, 9);
        assert_eq!(f.params, vec![Var { name: "c".into(), line: 6 }]);
        assert_eq!(f.locals[0].name, "old");
        assert_eq!(f.locals[0].uses, vec![8]);
        assert!(f.fields.is_empty());
    }

    #[test]
    fn typescript_params_locals_fields() {
        let code = "interface Card {\n  rank: number;\n  suit: string;\n}\n\nfunction play(first: number, second: number) {\n  let sum = first + second;\n  sum = sum * 2;\n  const note = \"played\";\n  return note;\n}\n\nclass Deck {\n  cards: Card[] = [];\n}\n";
        let s = src("typescript", code, 6, 11);
        assert_eq!(s.params, vec![Var { name: "first".into(), line: 6 }, Var { name: "second".into(), line: 6 }]);
        assert_eq!(s.locals[0].name, "sum");
        assert_eq!(s.locals[0].line, 7);
        assert_eq!(s.locals[0].uses, vec![8]);
        assert_eq!(s.locals[1].name, "note");
        assert_eq!(s.locals[1].uses, vec![10]);
        let iface = src("typescript", code, 1, 4);
        assert_eq!(iface.fields, vec![Var { name: "rank".into(), line: 2 }, Var { name: "suit".into(), line: 3 }]);
        let cls = src("typescript", code, 13, 15);
        assert_eq!(cls.fields, vec![Var { name: "cards".into(), line: 14 }]);
    }

    #[test]
    fn javascript_params_locals() {
        let code = "function mix(a, b) {\n  var out = a + b;\n  out = out / 2;\n  return out;\n}\n";
        let s = src("javascript", code, 1, 5);
        assert_eq!(s.params, vec![Var { name: "a".into(), line: 1 }, Var { name: "b".into(), line: 1 }]);
        assert_eq!(s.locals[0].name, "out");
        assert_eq!(s.locals[0].line, 2);
        assert_eq!(s.locals[0].uses, vec![3, 4]);
    }

    #[test]
    fn python_params_locals_fields() {
        let code = "def pour(amount, into):\n    total = amount + 1\n    total = total * 2\n    return total\n\nclass Cup:\n    size = 8\n    label = \"cup\"\n";
        let s = src("python", code, 1, 4);
        assert_eq!(s.params, vec![Var { name: "amount".into(), line: 1 }, Var { name: "into".into(), line: 1 }]);
        assert_eq!(s.locals[0].name, "total");
        assert_eq!(s.locals[0].line, 2);
        assert_eq!(s.locals[0].uses, vec![3, 4]);
        let c = src("python", code, 6, 8);
        assert_eq!(c.fields, vec![Var { name: "size".into(), line: 7 }, Var { name: "label".into(), line: 8 }]);
    }

    #[test]
    fn go_params_locals_fields() {
        let code = "type Cup struct {\n\tSize  int\n\tLabel string\n}\n\nfunc pour(a int, b string) int {\n\ttotal := a + 1\n\ttotal = total * 2\n\tname := \"cup\"\n\treturn total\n}\n";
        let s = src("go", code, 1, 4);
        assert_eq!(s.fields, vec![Var { name: "Size".into(), line: 2 }, Var { name: "Label".into(), line: 3 }]);
        let f = src("go", code, 6, 10);
        assert_eq!(f.params, vec![Var { name: "a".into(), line: 6 }, Var { name: "b".into(), line: 6 }]);
        assert_eq!(f.locals[0].name, "total");
        assert_eq!(f.locals[0].line, 7);
        assert_eq!(f.locals[0].uses, vec![8, 10]);
        assert_eq!(f.locals[1].name, "name");
    }

    #[test]
    fn non_ascii_source_lines_land_right() {
        let code = "fn snap(ähm: &str) -> usize {\n    let wort = ähm.len();\n    wort\n}\n";
        let s = src("rust", code, 1, 4);
        assert_eq!(s.params, vec![Var { name: "ähm".into(), line: 1 }]);
        assert_eq!(s.locals[0].name, "wort");
        assert_eq!(s.locals[0].uses, vec![3]);
    }
}
