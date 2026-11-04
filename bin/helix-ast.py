#!/usr/bin/env python3
"""
Universal AST & Relational Symbol Resolver v3 (HELIX 2.0 / Argon Spec)
Upgrades over v2:
1. Blind Mode (`--from-issue <file_or_text>`): Deterministic NL symbol extraction + Repo-IDF & Co-Locus ranking.
2. Fixes qualified dotted queries (`a.b.Class.method` -> target_class=`Class`, path_hint=`a/b`).
3. Fixes standalone ClassDef queries (`ValidationError`) in Tier 1 & emits Structural AST Skeletons in Tier 2
   (including `__init__`, method signatures with line numbers, and bottom-of-class anchor lines).
4. Adds 1-Hop Return-Sensitive Call-Site slicing and Path/Import-Ranked Test Discovery.
"""
import ast
import json
import math
import os
import re
import sys
from collections import defaultdict

IGNORES = {
    '.git', 'node_modules', '__pycache__', '.venv', '.venv311',
    'build', 'dist', '.tox', 'docs', 'locale', 'migrations'
}

def find_source_files(root_dir):
    py_files = []
    test_files = []
    for root, dirs, files in os.walk(root_dir):
        dirs[:] = [d for d in dirs if d not in IGNORES]
        for f in files:
            if f.endswith('.py'):
                full = os.path.join(root, f)
                rel = os.path.relpath(full, root_dir)
                if 'test' in rel.split(os.sep)[0].lower() or f.startswith('test_') or f.endswith('_test.py'):
                    test_files.append(full)
                else:
                    py_files.append(full)
    return py_files, test_files

def build_class_skeleton(lines, cls_info):
    """Builds a compact AST skeleton: Header + __init__ + 1-line method signatures + bottom 12 lines."""
    c_start = cls_info["lineno"]
    c_end = cls_info["end_lineno"]
    out = [f"# Class span: lines {c_start}..{c_end}"]

    methods = cls_info["methods"]
    if not methods:
        s = max(0, c_start - 1)
        e = min(len(lines), c_end)
        return "\n".join(f"{i+1}: {lines[i]}" for i in range(s, min(e, s + 35)))

    first_m_line = methods[0]["lineno"]
    for i in range(c_start - 1, min(first_m_line - 1, c_start + 15)):
        if i < len(lines):
            out.append(f"{i+1}: {lines[i]}")

    for m in methods:
        m_start = m["lineno"]
        m_end = m["end_lineno"]
        if m["is_init"] and (m_end - m_start) <= 25:
            for i in range(m_start - 1, min(len(lines), m_end)):
                out.append(f"{i+1}: {lines[i]}")
        else:
            sig_line = lines[m_start - 1] if m_start - 1 < len(lines) else f"    def {m['name']}(...):"
            out.append(f"{m_start}: {sig_line}  # ... [lines {m_start}..{m_end}]")

    tail_start = max(c_start - 1, c_end - 12)
    out.append("    # --- Bottom of class (insertion anchor) ---")
    for i in range(tail_start, min(len(lines), c_end)):
        out.append(f"{i+1}: {lines[i]}")
    return "\n".join(out)

class ComprehensiveVisitor(ast.NodeVisitor):
    def __init__(self, target_symbol, target_class=None):
        self.target_symbol = target_symbol
        self.target_class = target_class
        self.current_class = None
        self.classes = {}
        self.exact_matches = []
        self.class_matches = []

    def visit_ClassDef(self, node):
        prev = self.current_class
        self.current_class = node.name
        bases = []
        for b in node.bases:
            if isinstance(b, ast.Name):
                bases.append(b.id)
            elif hasattr(ast, "unparse"):
                bases.append(ast.unparse(b))

        methods = []
        for item in node.body:
            if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                methods.append({
                    "name": item.name,
                    "lineno": item.lineno,
                    "end_lineno": getattr(item, "end_lineno", item.lineno + 5),
                    "is_init": item.name == "__init__"
                })

        class_info = {
            "symbol": node.name,
            "kind": "class",
            "lineno": node.lineno,
            "end_lineno": getattr(node, "end_lineno", node.lineno + 15),
            "bases": bases,
            "methods": methods,
        }
        self.classes[node.name] = class_info

        if self.target_class is None and node.name == self.target_symbol:
            self.class_matches.append(class_info)

        self.generic_visit(node)
        self.current_class = prev

    def visit_FunctionDef(self, node):
        self._check_func(node)
        self.generic_visit(node)

    def visit_AsyncFunctionDef(self, node):
        self._check_func(node)
        self.generic_visit(node)

    def _check_func(self, node):
        if node.name == self.target_symbol:
            if self.target_class is None or self.current_class == self.target_class:
                self.exact_matches.append({
                    "symbol": node.name,
                    "kind": "method" if self.current_class else "function",
                    "parentClass": self.current_class,
                    "startLine": node.lineno,
                    "endLine": getattr(node, "end_lineno", node.lineno + 5),
                })

def find_1hop_callers(symbol_name, primary_file, root_dir, py_files, max_callers=5):
    """Finds top K return-sensitive call sites across source files."""
    if len(symbol_name) < 3 or symbol_name.startswith("__"):
        return []
    call_pat = re.compile(rf"\b{re.escape(symbol_name)}\s*\(")
    candidates = []
    primary_dir = os.path.dirname(primary_file)

    for f_path in py_files:
        try:
            with open(f_path, "r", encoding="utf-8", errors="ignore") as f:
                txt = f.read()
            if symbol_name not in txt:
                continue
            rel = os.path.relpath(f_path, root_dir)
            lines = txt.splitlines()
            for idx, line in enumerate(lines):
                stripped = line.strip()
                if stripped.startswith("def ") or stripped.startswith("class ") or stripped.startswith("#"):
                    continue
                if call_pat.search(line):
                    score = 1
                    if rel == primary_file:
                        score += 4
                    elif os.path.dirname(rel) == primary_dir:
                        score += 2
                    if any(k in line for k in ("=", "return ", "if ", "assert ", "super()")):
                        score += 5
                    start = max(0, idx - 2)
                    end = min(len(lines), idx + 3)
                    snippet = "\n".join(f"{i+1}: {lines[i]}" for i in range(start, end))
                    candidates.append((score, {"file": rel, "line": idx + 1, "snippet": snippet}))
        except Exception:
            continue

    candidates.sort(key=lambda x: x[0], reverse=True)
    return [c[1] for c in candidates[:max_callers]]

def map_candidate_tests(rel_file, root_dir, symbol_name, test_files):
    """Ranks test files by module path overlap, explicit imports, and symbol frequency."""
    base_mod = os.path.basename(rel_file).replace('.py', '')
    path_tokens = set(re.split(r'[/\\._]', rel_file.replace('.py', ''))) - {'django', 'sympy', 'src', 'lib', 'core'}
    scored_tests = []

    for tf_path in test_files:
        rel_tf = os.path.relpath(tf_path, root_dir)
        tf_tokens = set(re.split(r'[/\\._]', rel_tf.replace('.py', '')))
        path_overlap = len(path_tokens & tf_tokens)
        try:
            with open(tf_path, 'r', encoding='utf-8', errors='ignore') as tf:
                txt = tf.read()
            sym_count = txt.count(symbol_name)
            mod_count = txt.count(base_mod)
            if sym_count == 0 and path_overlap == 0:
                continue
            score = (path_overlap * 10.0) + (8.0 if mod_count > 0 else 0.0) + (math.log1p(sym_count) * 4.0)
            if score > 6.0:
                scored_tests.append((score, rel_tf))
        except Exception:
            continue

    scored_tests.sort(key=lambda x: x[0], reverse=True)
    return [t[1] for t in scored_tests[:3]]

def resolve_single_query(query, root_dir, py_files, test_files):
    parts = [p for p in query.strip("`'\"").split(".") if p]
    if not parts:
        return {"query": query, "status": "NOT_FOUND", "primary_loci": []}

    target_symbol = parts[-1]
    target_class = parts[-2] if len(parts) >= 2 and parts[-2][0].isupper() else (parts[-2] if len(parts) == 2 else None)
    path_hint = "/".join(parts[:-2]) if len(parts) > 2 else (parts[0] if len(parts) == 2 and parts[0].islower() else None)
    if path_hint and target_class == path_hint:
        target_class = None

    exact_results = []
    class_only_results = []
    parent_class_results = []

    for f_path in py_files:
        try:
            with open(f_path, "r", encoding="utf-8", errors="ignore") as f:
                content = f.read()
            if (target_class and target_class not in content) and (target_symbol not in content):
                continue

            tree = ast.parse(content, filename=f_path)
            visitor = ComprehensiveVisitor(target_symbol, target_class)
            visitor.visit(tree)

            rel_file = os.path.relpath(f_path, root_dir)
            path_bonus = 1 if (path_hint and path_hint in rel_file.replace("\\", "/")) else 0
            lines = content.splitlines()

            for m in visitor.exact_matches:
                start = max(0, m["startLine"] - 1)
                end = min(len(lines), m["endLine"])
                m["file"] = rel_file
                m["preview"] = "\n".join(f"{i+1}: {lines[i]}" for i in range(start, end))
                m["_rank"] = path_bonus
                exact_results.append(m)

            for c in visitor.class_matches:
                class_only_results.append({
                    "symbol": c["symbol"],
                    "kind": "class",
                    "file": rel_file,
                    "span": [c["lineno"], c["end_lineno"]],
                    "bases": c["bases"],
                    "methods": [meth["name"] for meth in c["methods"]],
                    "preview": build_class_skeleton(lines, c),
                    "_rank": path_bonus
                })

            if target_class and target_class in visitor.classes:
                cls_info = visitor.classes[target_class]
                parent_class_results.append({
                    "symbol": target_class,
                    "missing_child": target_symbol,
                    "file": rel_file,
                    "span": [cls_info["lineno"], cls_info["end_lineno"]],
                    "bases": cls_info["bases"],
                    "methods": [meth["name"] for meth in cls_info["methods"]],
                    "preview": build_class_skeleton(lines, cls_info),
                    "_rank": path_bonus
                })
        except Exception:
            continue

    exact_results.sort(key=lambda x: x.pop("_rank", 0), reverse=True)
    class_only_results.sort(key=lambda x: x.pop("_rank", 0), reverse=True)
    parent_class_results.sort(key=lambda x: x.pop("_rank", 0), reverse=True)

    if exact_results:
        matched_file = exact_results[0]["file"]
        return {
            "query": query,
            "resolution_tier": "TIER_1_EXACT_AST",
            "status": "RESOLVED",
            "ambiguous": len(exact_results) > 1,
            "primary_loci": exact_results[:4],
            "relational_1hop_callers": find_1hop_callers(target_symbol, matched_file, root_dir, py_files),
            "candidate_test_files": map_candidate_tests(matched_file, root_dir, target_symbol, test_files)
        }

    if class_only_results:
        c_match = class_only_results[0]
        return {
            "query": query,
            "resolution_tier": "TIER_1_CLASS_SKELETON_AST",
            "status": "RESOLVED",
            "ambiguous": len(class_only_results) > 1,
            "primary_loci": class_only_results[:3],
            "relational_1hop_callers": find_1hop_callers(target_symbol, c_match["file"], root_dir, py_files),
            "candidate_test_files": map_candidate_tests(c_match["file"], root_dir, target_symbol, test_files)
        }

    if parent_class_results:
        p_match = parent_class_results[0]
        return {
            "query": query,
            "resolution_tier": "TIER_2_PARENT_CLASS_FALLBACK",
            "status": "RESOLVED",
            "ambiguous": len(parent_class_results) > 1,
            "note": f"Method '{target_symbol}' not yet defined on class '{target_class}'. Structural class skeleton + bottom insertion anchor provided.",
            "primary_loci": [p_match],
            "relational_1hop_callers": find_1hop_callers(target_class, p_match["file"], root_dir, py_files),
            "candidate_test_files": map_candidate_tests(p_match["file"], root_dir, target_class, test_files)
        }

    # Tier 3: Scoped Lexical Fallback
    grep_hits = []
    symbol_to_search = target_class if target_class else target_symbol
    pattern = re.compile(rf"\b{re.escape(symbol_to_search)}\b")
    for f_path in py_files:
        try:
            with open(f_path, "r", encoding="utf-8", errors="ignore") as f:
                content = f.read()
            if symbol_to_search in content:
                rel_file = os.path.relpath(f_path, root_dir)
                lines = content.splitlines()
                for idx, line in enumerate(lines):
                    if pattern.search(line):
                        start = max(0, idx - 3)
                        end = min(len(lines), idx + 8)
                        grep_hits.append({
                            "symbol": symbol_to_search,
                            "file": rel_file,
                            "line": idx + 1,
                            "preview": "\n".join(f"{i+1}: {lines[i]}" for i in range(start, end))
                        })
                        if len(grep_hits) >= 3:
                            break
        except Exception:
            continue
        if len(grep_hits) >= 3:
            break

    if grep_hits:
        return {
            "query": query,
            "resolution_tier": "TIER_3_LEXICAL_FALLBACK",
            "status": "RESOLVED",
            "ambiguous": len(grep_hits) > 1,
            "primary_loci": grep_hits,
            "candidate_test_files": map_candidate_tests(grep_hits[0]["file"], root_dir, symbol_to_search, test_files)
        }

    return {"query": query, "resolution_tier": "EXHAUSTED", "status": "NOT_FOUND", "primary_loci": []}

def extract_queries_from_issue(issue_text, py_files, top_k=4):
    """Deterministic Blind-Mode Extractor: Multi-channel NER + Repo-IDF + Co-Locus Cohesion."""
    STOPWORDS = {
        'True', 'False', 'None', 'self', 'cls', 'return', 'print', 'object', 'str', 'int',
        'list', 'dict', 'set', 'tuple', 'super', 'Exception', 'TypeError', 'ValueError', 'KeyError'
    }
    channel_scores = defaultdict(float)

    # Channel 1: Traceback frames (w=10.0)
    for m in re.finditer(r'File "[^"]*?([a-zA-Z0-9_/]+\.py)", line \d+, in ([a-zA-Z_]\w*)', issue_text):
        func = m.group(2)
        if func not in STOPWORDS and not func.startswith('test_'):
            channel_scores[func] += 10.0

    # Channel 2: Backticked identifiers (w=6.0)
    for m in re.finditer(r'`([a-zA-Z_][a-zA-Z0-9_.]*(?:\(\))?)`', issue_text):
        tok = m.group(1).rstrip('()')
        if tok not in STOPWORDS and len(tok) >= 3:
            channel_scores[tok] += 6.0

    # Channel 3: Dotted paths, CamelCase, and snake_case/dunder in text (w=3.5)
    for m in re.finditer(r'\b([A-Z][a-zA-Z0-9_]+\.[a-zA-Z_][a-zA-Z0-9_.]*)\b', issue_text):
        channel_scores[m.group(1)] += 5.0
    for m in re.finditer(r'\b([A-Z][a-z0-9]+(?:[A-Z][a-zA-Z0-9_]*)+)\b', issue_text):
        if m.group(1) not in STOPWORDS:
            channel_scores[m.group(1)] += 3.5
    for m in re.finditer(r'\b(__[a-z0-9_]+__|[a-z][a-z0-9]*_[a-z0-9_]+)\b', issue_text):
        tok = m.group(1)
        if tok not in STOPWORDS and not tok.startswith('test_') and len(tok) > 4:
            channel_scores[tok] += 2.5

    if not channel_scores:
        return []

    # Fast single-pass repository definition & document-frequency scan
    def_files = defaultdict(set)
    doc_freq = defaultdict(int)
    base_tokens = {k.split('.')[-1] for k in channel_scores} | {k.split('.')[0] for k in channel_scores}

    for f_path in py_files:
        try:
            with open(f_path, "r", encoding="utf-8", errors="ignore") as f:
                txt = f.read()
            for bt in base_tokens:
                if bt in txt:
                    doc_freq[bt] += 1
                    if re.search(rf"^\s*(?:class|def|async\s+def)\s+{re.escape(bt)}\b", txt, re.M):
                        def_files[bt].add(f_path)
        except Exception:
            continue

    # Synthesize Co-Locus pairs (Class + method mentioned separately in the issue)
    classes_in_issue = [t for t in base_tokens if t and t[0].isupper() and def_files[t]]
    methods_in_issue = [t for t in base_tokens if t and not t[0].isupper() and len(t) >= 4]
    for cls_tok in classes_in_issue:
        for meth_tok in methods_in_issue:
            if (def_files[cls_tok] & def_files[meth_tok]) or meth_tok.startswith("__"):
                compound = f"{cls_tok}.{meth_tok}"
                channel_scores[compound] += (channel_scores[cls_tok] + channel_scores[meth_tok]) * 0.85

    final_ranked = []
    for cand, raw_w in channel_scores.items():
        leaf = cand.split('.')[-1]
        root_sym = cand.split('.')[0]
        anchor = root_sym if ('.' in cand and def_files[root_sym]) else leaf
        n_defs = len(def_files[anchor])
        if n_defs == 0 and '.' not in cand:
            continue
        df = max(1, doc_freq[anchor])
        specificity = 1.0 / (math.log(math.e + df) * math.sqrt(max(1, n_defs)))
        co_locus_bonus = 1.6 if '.' in cand else 1.0
        final_ranked.append((raw_w * specificity * co_locus_bonus, cand))

    final_ranked.sort(key=lambda x: x[0], reverse=True)
    selected = []
    for _, q in final_ranked:
        if not any(q in existing or existing in q for existing in selected):
            selected.append(q)
        if len(selected) >= top_k:
            break
    return selected

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"status": "ERROR", "message": "Usage: helix-ast.py <queries | --from-issue text_or_file> [rootDir]"}))
        sys.exit(1)

    if sys.argv[1] == "--from-issue":
        issue_arg = sys.argv[2] if len(sys.argv) > 2 else ""
        root_dir = sys.argv[3] if len(sys.argv) > 3 else "."
        issue_text = open(issue_arg, "r", encoding="utf-8").read() if os.path.isfile(issue_arg) else issue_arg
        py_files, test_files = find_source_files(root_dir)
        extracted_queries = extract_queries_from_issue(issue_text, py_files)
    else:
        extracted_queries = [q.strip() for q in sys.argv[1].split(",") if q.strip()]
        root_dir = sys.argv[2] if len(sys.argv) > 2 else "."
        py_files, test_files = find_source_files(root_dir)

    results = [resolve_single_query(q, root_dir, py_files, test_files) for q in extracted_queries]
    output = {
        "parser": "universal_ast_v3",
        "root": root_dir,
        "extracted_queries": extracted_queries,
        "queries_count": len(results),
        "bundle": results[0] if len(results) == 1 else results
    }
    print(json.dumps(output, indent=2))

if __name__ == "__main__":
    main()
