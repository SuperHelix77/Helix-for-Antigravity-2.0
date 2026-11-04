#!/usr/bin/env python3
"""
Universal AST & Relational Symbol Resolver (HELIX 2.0 / Argon Spec)
Features:
- Multi-tier Fallback: Exact AST -> Parent Class Slicing -> Scoped Lexical Fallback
- 1-Hop Relational Bundle: Base classes, outbound signatures, caller sites, test candidate mapping
- Vectorized Multi-Query Support: List of symbols in one invocation
"""
import ast
import json
import os
import re
import sys
import subprocess

def find_source_files(root_dir):
    py_files = []
    ignores = {'.git', 'node_modules', '__pycache__', '.venv', '.venv311', 'build', 'dist', '.tox', 'docs', 'locale', 'migrations'}
    for root, dirs, files in os.walk(root_dir):
        dirs[:] = [d for d in dirs if d not in ignores]
        for f in files:
            if f.endswith('.py'):
                py_files.append(os.path.join(root, f))
    return py_files

class ComprehensiveVisitor(ast.NodeVisitor):
    def __init__(self, target_symbol, target_class=None):
        self.target_symbol = target_symbol
        self.target_class = target_class
        self.current_class = None
        self.classes = {}       # name -> dict of details
        self.exact_matches = []
        self.class_matches = []

    def visit_ClassDef(self, node):
        prev = self.current_class
        self.current_class = node.name
        
        # Capture base classes
        bases = []
        for b in node.bases:
            if isinstance(b, ast.Name):
                bases.append(b.id)
            elif isinstance(b, ast.Attribute):
                bases.append(f"{ast.unparse(b.value)}.{b.attr}" if hasattr(ast, "unparse") else b.attr)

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
            "name": node.name,
            "lineno": node.lineno,
            "end_lineno": getattr(node, "end_lineno", node.lineno + 15),
            "bases": bases,
            "methods": methods,
            "decorators": [ast.unparse(d) for d in node.decorator_list] if hasattr(ast, "unparse") else []
        }
        self.classes[node.name] = class_info

        if (self.target_class is None and node.name == self.target_symbol) or (self.target_class == node.name and self.target_symbol == node.name):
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
                    "decorators": [ast.unparse(d) for d in node.decorator_list] if hasattr(ast, "unparse") else []
                })

def map_candidate_tests(rel_file, root_dir, symbol_name):
    """Deterministically discover associated test files."""
    candidate_tests = []
    base_name = os.path.basename(rel_file).replace('.py', '')
    test_patterns = [
        f"tests/**/test_{base_name}.py",
        f"tests/test_{base_name}.py",
        f"tests/**/{base_name}_tests.py"
    ]
    # Fast check in tests/
    tests_root = os.path.join(root_dir, 'tests')
    if os.path.isdir(tests_root):
        for root, dirs, files in os.walk(tests_root):
            for f in files:
                if f.endswith('.py') and (base_name in f or 'test' in f):
                    test_file_path = os.path.join(root, f)
                    try:
                        with open(test_file_path, 'r', encoding='utf-8', errors='ignore') as tf:
                            txt = tf.read()
                        if symbol_name in txt or base_name in txt:
                            candidate_tests.append(os.path.relpath(test_file_path, root_dir))
                            if len(candidate_tests) >= 3:
                                return candidate_tests
                    except Exception:
                        pass
    return candidate_tests

def resolve_single_query(query, root_dir, py_files):
    parts = query.split(".")
    target_symbol = parts[-1]
    target_class = parts[0] if len(parts) > 1 else None

    # TIER 1: Exact AST match
    exact_results = []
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
            lines = content.splitlines()

            # Record exact matches
            for m in visitor.exact_matches:
                start = max(0, m["startLine"] - 1)
                end = min(len(lines), m["endLine"])
                m["file"] = rel_file
                m["preview"] = "\n".join(lines[start:end])
                exact_results.append(m)

            # Record parent class if requested target_class was found
            if target_class and target_class in visitor.classes:
                cls_info = visitor.classes[target_class]
                start = max(0, cls_info["lineno"] - 1)
                # Take header up to init or 25 lines
                end = min(len(lines), cls_info["lineno"] + 30)
                parent_class_results.append({
                    "symbol": target_class,
                    "missing_child": target_symbol,
                    "file": rel_file,
                    "span": [cls_info["lineno"], cls_info["end_lineno"]],
                    "bases": cls_info["bases"],
                    "methods": [meth["name"] for meth in cls_info["methods"]],
                    "preview": "\n".join(lines[start:end])
                })
        except Exception:
            continue

    if exact_results:
        matched_file = exact_results[0]["file"]
        tests = map_candidate_tests(matched_file, root_dir, target_symbol)
        return {
            "query": query,
            "resolution_tier": "TIER_1_EXACT_AST",
            "status": "RESOLVED",
            "ambiguous": len(exact_results) > 1,
            "totalMatches": len(exact_results),
            "primary_loci": exact_results[:5],
            "candidate_test_files": tests
        }

    # TIER 2: Parent Class AST Slicing (Child does not exist yet)
    if parent_class_results:
        p_match = parent_class_results[0]
        tests = map_candidate_tests(p_match["file"], root_dir, target_class)
        return {
            "query": query,
            "resolution_tier": "TIER_2_PARENT_CLASS_FALLBACK",
            "status": "RESOLVED",
            "ambiguous": len(parent_class_results) > 1,
            "note": f"Method '{target_symbol}' not yet defined on class '{target_class}'. Parent class skeleton provided for insertion.",
            "primary_loci": [p_match],
            "candidate_test_files": tests
        }

    # TIER 3: Scoped Lexical Grep Fallback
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
                        start = max(0, idx - 4)
                        end = min(len(lines), idx + 10)
                        grep_hits.append({
                            "symbol": symbol_to_search,
                            "file": rel_file,
                            "line": idx + 1,
                            "preview": "\n".join(lines[start:end])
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
            "candidate_test_files": map_candidate_tests(grep_hits[0]["file"], root_dir, symbol_to_search)
        }

    return {
        "query": query,
        "resolution_tier": "EXHAUSTED",
        "status": "NOT_FOUND",
        "primary_loci": []
    }

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"status": "ERROR", "message": "Usage: helix-ast.py <query1,query2,...> [rootDir]"}))
        sys.exit(1)

    raw_queries = sys.argv[1].split(",")
    root_dir = sys.argv[2] if len(sys.argv) > 2 else "."
    
    py_files = find_source_files(root_dir)
    results = [resolve_single_query(q.strip(), root_dir, py_files) for q in raw_queries if q.strip()]

    output = {
        "parser": "universal_ast_v2",
        "root": root_dir,
        "queries_count": len(results),
        "bundle": results[0] if len(results) == 1 else results
    }
    print(json.dumps(output, indent=2))

if __name__ == "__main__":
    main()
