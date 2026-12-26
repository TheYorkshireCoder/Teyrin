/*
 * Inline Python helper scripts used inside sandboxed/remote code workspaces.
 * Extracted verbatim from code-workspaces.ts to reduce file size without
 * changing runtime behaviour.
 */

/** Lists build output for export: rejects symlinks, .git and special files. */
export const PYTHON_ARTIFACT_INVENTORY_SCRIPT = `
import json, os, stat, sys
req = json.load(sys.stdin)
max_files = req["maxFiles"]
max_bytes = req["maxBytes"]
root = os.path.realpath(".")
def fail(message):
    print(json.dumps({"error": message}))
    sys.exit(3)
def bad_seg(name):
    low = name.lower().rstrip(". ")
    return low == ".git" or low == "git~1"
found = {}
total = [0]
def add(rel, full):
    info = os.lstat(full)
    if stat.S_ISLNK(info.st_mode):
        fail("Refusing to export a symlink: " + rel)
    if not stat.S_ISREG(info.st_mode):
        fail("Refusing to export a non-regular file: " + rel)
    if rel in found:
        return
    found[rel] = info.st_size
    total[0] += info.st_size
    if len(found) > max_files:
        fail("Too many files to export (limit " + str(max_files) + ").")
    if total[0] > max_bytes:
        fail("The build output is larger than the export size limit.")
def walk_error(error):
    fail("Could not read the build output: " + str(error))
for item in req["paths"]:
    parts = [p for p in item.split("/") if p and p != "."]
    cur = root
    for part in parts:
        if bad_seg(part):
            fail("Git metadata cannot be exported: " + item)
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            fail("Refusing to export through a symlink: " + item)
    if not os.path.lexists(cur):
        fail("Not found in the workspace: " + item + ". Run the build first.")
    if os.path.isdir(cur):
        for dp, dnames, fnames in os.walk(cur, followlinks=False, onerror=walk_error):
            dnames.sort()
            for d in dnames:
                if bad_seg(d):
                    fail("Git metadata cannot be exported: " + os.path.join(dp, d))
                if os.path.islink(os.path.join(dp, d)):
                    fail("Refusing to export a symlink: " + os.path.relpath(os.path.join(dp, d), root))
            for fn in sorted(fnames):
                if bad_seg(fn):
                    fail("Git metadata cannot be exported: " + os.path.join(dp, fn))
                full = os.path.join(dp, fn)
                add(os.path.relpath(full, root).replace(os.sep, "/"), full)
    else:
        add("/".join(parts), cur)
print(json.dumps({"files": [[k, found[k]] for k in found]}))
`;

export const PYTHON_DETECT_CRLF_SCRIPT = `
import subprocess, sys

path, base, old_path = sys.argv[1], sys.argv[2], sys.argv[3]
data = b""
try:
    if path and path != "/dev/null":
        with open(path, "rb") as fh:
            data = fh.read(65536)
except OSError:
    pass
if not data and old_path and old_path != "/dev/null":
    proc = subprocess.run(
        ["git", "show", f"{base}:{old_path}"],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    data = proc.stdout[:65536]
crlf = data.count(b"\\r\\n")
lf = data.count(b"\\n") - crlf
print("crlf" if crlf > 0 and crlf >= lf else "lf")
`.trim();

export const SANDBOX_PATH_GUARD_SH = `
teyrin_is_git_rel() {
  local _rel="$1" _seg _lower
  local -a _segs=()
  IFS='/' read -r -a _segs <<< "$_rel"
  for _seg in "\${_segs[@]}"; do
    _lower=$(printf '%s' "$_seg" | tr '[:upper:]' '[:lower:]')
    while [[ "$_lower" == *"." || "$_lower" == *" " ]]; do
      _lower="\${_lower%?}"
    done
    if [ "$_lower" = ".git" ] || [ "$_lower" = "git~1" ]; then
      return 0
    fi
  done
  return 1
}

teyrin_check_path() {
  local _mode="$1" _target="$2" _root _cur="" _seg _real _rel
  _root=$(realpath -e -- .) || { echo "Workspace root is inaccessible."; return 13; }
  if [ "$_target" = "." ]; then
    if [ "$_mode" = "write" ]; then
      echo "Refusing to modify workspace root."
      return 13
    fi
    return 0
  fi
  if teyrin_is_git_rel "$_target"; then
    echo "Refusing to access internal git metadata path \\"$_target\\"."
    return 13
  fi
  local -a _parts=()
  IFS='/' read -r -a _parts <<< "$_target"
  for _seg in "\${_parts[@]}"; do
    [ -z "$_seg" ] && continue
    if [ -z "$_cur" ]; then _cur="$_seg"; else _cur="$_cur/$_seg"; fi
    if [ -L "$_cur" ]; then
      if [ "$_mode" = "write" ]; then
        echo "Refusing to modify through symlink at \\"$_target\\"."
        return 13
      fi
      _real=$(realpath -e -- "$_cur" 2>/dev/null) || {
        echo "Refusing to follow broken or inaccessible symlink at \\"$_target\\"."
        return 13
      }
      if [ "$_real" != "$_root" ] && [[ "$_real" != "$_root/"* ]]; then
        echo "Refusing to access symlink escaping workspace at \\"$_target\\"."
        return 13
      fi
      _rel="\${_real#"$_root"}"
      _rel="\${_rel#/}"
      if [ -n "$_rel" ] && teyrin_is_git_rel "$_rel"; then
        echo "Refusing to access internal git metadata via symlink at \\"$_target\\"."
        return 13
      fi
      continue
    fi
    if [ ! -e "$_cur" ]; then
      break
    fi
    _real=$(realpath -e -- "$_cur" 2>/dev/null) || {
      echo "Could not resolve \\"$_target\\" inside the workspace."
      return 13
    }
    if [ "$_real" != "$_root" ] && [[ "$_real" != "$_root/"* ]]; then
      echo "Refusing to access path outside workspace at \\"$_target\\"."
      return 13
    fi
    _rel="\${_real#"$_root"}"
    _rel="\${_rel#/}"
    if [ -n "$_rel" ] && teyrin_is_git_rel "$_rel"; then
      echo "Refusing to access internal git metadata path \\"$_target\\"."
      return 13
    fi
  done
  return 0
}
`.trim();

export const PYTHON_REPLACE_SCRIPT = `
import json, os, re, sys

payload = json.loads(sys.stdin.read())
path = payload["path"]
edits = payload["edits"]
max_bytes = int(payload.get("maxBytes", 1048576))

def is_git_segment(seg):
    lower = seg.lower().rstrip(". ")
    return lower in (".git", "git~1")

def assert_safe_write_path(rel_path):
    root_real = os.path.realpath(".")
    clean = rel_path.replace("\\\\", "/")
    if not clean or clean.startswith("/") or ".." in clean.split("/"):
        print(f"Refusing to modify unsafe path: {rel_path}")
        sys.exit(13)
    parts = [p for p in clean.split("/") if p and p != "."]
    if not parts or any(is_git_segment(p) for p in parts):
        print(f"Refusing to modify internal git metadata path: {rel_path}")
        sys.exit(13)
    cur = "."
    for part in parts:
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            print(f"Refusing to modify through symlink: {rel_path}")
            sys.exit(13)
        if os.path.exists(cur):
            cur_real = os.path.realpath(cur)
            if cur_real != root_real and not cur_real.startswith(root_real + os.sep):
                print(f"Refusing to modify path outside workspace: {rel_path}")
                sys.exit(13)
            rel_real = os.path.relpath(cur_real, root_real).replace("\\\\", "/")
            if rel_real != "." and any(is_git_segment(s) for s in rel_real.split("/")):
                print(f"Refusing to modify internal git metadata path: {rel_path}")
                sys.exit(13)

assert_safe_write_path(path)
no_follow = getattr(os, "O_NOFOLLOW", 0)

try:
    read_fd = os.open(path, os.O_RDONLY | no_follow)
    with os.fdopen(read_fd, "r", encoding="utf-8", newline="") as fh:
        content = fh.read()
except FileNotFoundError:
    print(f"No such file: {path}")
    sys.exit(2)
except UnicodeDecodeError:
    print(f"{path} is not valid UTF-8 text.")
    sys.exit(2)
except OSError as exc:
    print(f"Refusing to edit {path}: {exc}")
    sys.exit(13)

def to_crlf(text):
    return text.replace("\\r\\n", "\\n").replace("\\n", "\\r\\n")

def to_lf(text):
    return text.replace("\\r\\n", "\\n")

def strip_bom(text):
    return text[1:] if text.startswith("\\ufeff") else text

def trim_line(text):
    return strip_bom(text).strip()

def collapse_ws(text):
    return re.sub(r"[ \\t]+", " ", trim_line(text))

def leading_indent(line):
    m = re.match(r"^[ \\t]*", line)
    return m.group(0) if m else ""

def index_lines(text):
    out = []
    line_num = 1
    pos = 0
    total = len(text)
    while pos < total:
        nl = text.find("\\n", pos)
        if nl == -1:
            out.append((line_num, pos, total, total, text[pos:total], ""))
            break
        is_crlf = nl > pos and text[nl - 1] == "\\r"
        text_end = nl - 1 if is_crlf else nl
        eol = "\\r\\n" if is_crlf else "\\n"
        out.append((line_num, pos, text_end, nl + 1, text[pos:text_end], eol))
        pos = nl + 1
        line_num += 1
    return out

def split_target(raw):
    norm = to_lf(raw)
    if norm.endswith("\\n"):
        return norm[:-1].split("\\n"), True
    return norm.split("\\n"), False

def fmt_range(start_l, end_l):
    return f"{start_l}" if start_l == end_l else f"{start_l}-{end_l}"

def fmt_lines(pairs):
    shown = [fmt_range(a, b) for a, b in pairs[:10]]
    if len(pairs) > 10:
        shown.append(f"+{len(pairs) - 10} more")
    return ", ".join(shown)

def find_exact_spans(text, needle):
    spans = []
    pos = 0
    step = len(needle)
    if step == 0:
        return spans
    trimmed_needle = needle[:-1] if needle.endswith("\\n") else needle
    inner_nl = trimmed_needle.count("\\n")
    while True:
        found = text.find(needle, pos)
        if found < 0:
            break
        start_l = text.count("\\n", 0, found) + 1
        spans.append((found, found + step, start_l, start_l + inner_nl))
        pos = found + step
    return spans

INDENT_SENSITIVE_EXTS = {
    ".py", ".pyi", ".pyw", ".yaml", ".yml", ".coffee", ".pug", ".jade",
    ".haml", ".sass", ".slim", ".nim", ".hs", ".lhs", ".fs", ".fsi",
    ".fsx", ".mk", ".styl",
}
PYTHON_EXTS = {".py", ".pyi", ".pyw"}
HASH_COMMENT_EXTS = {
    ".py", ".pyi", ".pyw", ".yaml", ".yml", ".toml", ".sh", ".bash", ".zsh",
    ".rb", ".r", ".pl", ".mk", ".cfg", ".ini", ".conf",
}
SHELL_EXTS = {".sh", ".bash", ".zsh"}
REGEX_PRECEDING_KEYWORDS = {
    "return", "case", "throw", "typeof", "void", "delete", "in", "instanceof",
    "new", "of", "await", "yield", "do", "else", "export", "default",
}
CONTROL_PAREN_KEYWORDS = {"if", "while", "for", "with"}
PYTHON_BLOCK_HEADER_RE = re.compile(
    r"^[ \\t]*(?:async[ \\t]+)?(?:def|class|if|elif|else|for|while|try|except|finally|with)\\b.*:[ \\t]*(?:#.*)?$"
)

def resolve_language_profile(file_label, sample_lines):
    norm = (file_label or "").replace("\\\\", "/")
    base = norm.rsplit("/", 1)[-1].lower()
    dot = base.rfind(".")
    ext = base[dot:] if dot > 0 else ""
    first_line = strip_bom(sample_lines[0]) if sample_lines else ""
    has_py_shebang = bool(re.match(r"^#!.*\\bpython", first_line, re.I))
    has_sh_shebang = bool(re.match(r"^#!.*\\b(?:ba|z|k|a)?sh\\b", first_line, re.I))
    is_makefile = base in ("makefile", "gnumakefile") or ext == ".mk"
    is_dockerfile = base == "dockerfile" or base.startswith("dockerfile.")

    if ext in PYTHON_EXTS or has_py_shebang:
        return {
            "c_comments": False,
            "hash_comments": True,
            "indent_sensitive": True,
            "regex_literals": False,
            "template_literals": False,
        }
    if ext in HASH_COMMENT_EXTS or is_makefile or is_dockerfile or has_sh_shebang:
        return {
            "c_comments": False,
            "hash_comments": True,
            "indent_sensitive": (ext in INDENT_SENSITIVE_EXTS) or is_makefile,
            "regex_literals": False,
            "template_literals": (ext in SHELL_EXTS) or has_sh_shebang,
        }
    looks_like_unlabeled_py = (
        not ext
        and not any(("{" in l or "}" in l) for l in sample_lines)
        and any(PYTHON_BLOCK_HEADER_RE.match(l) for l in sample_lines)
    )
    return {
        "c_comments": not looks_like_unlabeled_py,
        "hash_comments": looks_like_unlabeled_py,
        "indent_sensitive": (ext in INDENT_SENSITIVE_EXTS) or looks_like_unlabeled_py,
        "regex_literals": not looks_like_unlabeled_py,
        "template_literals": not looks_like_unlabeled_py,
    }

def scan_lines_literal_safe(lines, profile):
    multiline_kind = None
    template_stack = []
    results = []
    c_comments = profile["c_comments"]
    hash_comments = profile["hash_comments"]
    regex_literals = profile["regex_literals"]
    template_literals = profile["template_literals"]

    for line in lines:
        raw = strip_bom(line)
        n = len(raw)
        starts_in_ml_lit = multiline_kind in ("triple_double", "triple_single") or len(template_stack) > 0
        uncertain = False
        out = []
        pending_space = False
        has_output = False
        prev_token = "expr_start"
        last_kw_paren = False
        paren_ctrl_stack = []

        def emit(text):
            nonlocal pending_space, has_output
            if not text:
                return
            if pending_space and has_output:
                out.append(" ")
            pending_space = False
            out.append(text)
            has_output = True

        i = 0
        while i < n:
            if multiline_kind == "block_comment":
                close = raw.find("*/", i)
                if close == -1:
                    emit(raw[i:])
                    i = n
                else:
                    emit(raw[i:close + 2])
                    multiline_kind = None
                    i = close + 2
                continue

            if multiline_kind in ("triple_double", "triple_single"):
                delim = '"""' if multiline_kind == "triple_double" else "'''"
                seg_start = i
                closed = False
                while i < n:
                    if raw[i] == "\\\\" and i + 1 < n:
                        i += 2
                        continue
                    if raw.startswith(delim, i):
                        i += 3
                        multiline_kind = None
                        prev_token = "value"
                        last_kw_paren = False
                        closed = True
                        break
                    i += 1
                emit(raw[seg_start:i])
                if not closed:
                    i = n
                continue

            if template_stack:
                top = template_stack[-1]
                if top[0] == "template":
                    seg_start = i
                    while i < n:
                        ch = raw[i]
                        if ch == "\\\\" and i + 1 < n:
                            i += 2
                            continue
                        if ch == "\`":
                            i += 1
                            template_stack.pop()
                            if not template_stack:
                                prev_token = "value"
                                last_kw_paren = False
                            break
                        if ch == "$" and i + 1 < n and raw[i + 1] == "{":
                            i += 2
                            template_stack.append(["template_expr", 1])
                            break
                        i += 1
                    emit(raw[seg_start:i])
                    continue

                seg_start = i
                while i < n:
                    ch = raw[i]
                    if ch == "\`":
                        i += 1
                        template_stack.append(["template", 0])
                        break
                    if ch in ('"', "'"):
                        quote = ch
                        i += 1
                        closed = False
                        while i < n:
                            if raw[i] == "\\\\" and i + 1 < n:
                                i += 2
                                continue
                            if raw[i] == quote:
                                i += 1
                                closed = True
                                break
                            i += 1
                        if not closed:
                            uncertain = True
                            break
                        continue
                    if c_comments and ch == "/" and i + 1 < n and raw[i + 1] == "/":
                        i = n
                        break
                    if c_comments and ch == "/" and i + 1 < n and raw[i + 1] == "*":
                        close = raw.find("*/", i + 2)
                        if close == -1:
                            uncertain = True
                            i = n
                            break
                        i = close + 2
                        continue
                    if ch == "{":
                        top[1] += 1
                        i += 1
                        continue
                    if ch == "}":
                        top[1] -= 1
                        i += 1
                        if top[1] == 0:
                            template_stack.pop()
                            break
                        continue
                    i += 1
                emit(raw[seg_start:i])
                continue

            ch = raw[i]
            if ch in (" ", "\\t"):
                while i < n and raw[i] in (" ", "\\t"):
                    i += 1
                pending_space = True
                continue

            if hash_comments and ch == "#":
                emit(raw[i:].rstrip())
                i = n
                break

            if c_comments and ch == "/" and i + 1 < n and raw[i + 1] == "/":
                emit(raw[i:].rstrip())
                i = n
                break

            if c_comments and ch == "/" and i + 1 < n and raw[i + 1] == "*":
                close = raw.find("*/", i + 2)
                if close == -1:
                    emit(raw[i:])
                    multiline_kind = "block_comment"
                    i = n
                else:
                    emit(raw[i:close + 2])
                    i = close + 2
                continue

            if raw.startswith('"""', i) or raw.startswith("'''", i):
                delim = raw[i:i + 3]
                emit(delim)
                multiline_kind = "triple_double" if delim == '"""' else "triple_single"
                i += 3
                continue

            if ch in ('"', "'"):
                start = i
                quote = ch
                i += 1
                closed = False
                while i < n:
                    if raw[i] == "\\\\" and i + 1 < n:
                        i += 2
                        continue
                    if raw[i] == quote:
                        i += 1
                        closed = True
                        break
                    i += 1
                emit(raw[start:i])
                if not closed:
                    uncertain = True
                else:
                    prev_token = "value"
                    last_kw_paren = False
                continue

            if template_literals and ch == "\`":
                emit("\`")
                template_stack.append(["template", 0])
                i += 1
                continue

            if regex_literals and ch == "/" and prev_token == "expr_start":
                start = i
                i += 1
                in_class = False
                closed = False
                while i < n:
                    rc = raw[i]
                    if rc == "\\\\" and i + 1 < n:
                        i += 2
                        continue
                    if rc == "[" and not in_class:
                        in_class = True
                        i += 1
                        continue
                    if rc == "]" and in_class:
                        in_class = False
                        i += 1
                        continue
                    if rc == "/" and not in_class:
                        i += 1
                        while i < n and (("a" <= raw[i] <= "z") or ("A" <= raw[i] <= "Z")):
                            i += 1
                        closed = True
                        break
                    i += 1
                emit(raw[start:i])
                if not closed or in_class:
                    uncertain = True
                else:
                    prev_token = "value"
                    last_kw_paren = False
                continue

            if ("a" <= ch <= "z") or ("A" <= ch <= "Z") or ch in ("_", "$"):
                start = i
                i += 1
                while i < n and (("a" <= raw[i] <= "z") or ("A" <= raw[i] <= "Z") or ("0" <= raw[i] <= "9") or raw[i] in ("_", "$")):
                    i += 1
                ident = raw[start:i]
                emit(ident)
                prev_token = "expr_start" if ident in REGEX_PRECEDING_KEYWORDS else "value"
                last_kw_paren = ident in CONTROL_PAREN_KEYWORDS
                continue

            if "0" <= ch <= "9":
                start = i
                i += 1
                while i < n and (("0" <= raw[i] <= "9") or ("a" <= raw[i] <= "z") or ("A" <= raw[i] <= "Z") or raw[i] in (".", "_")):
                    i += 1
                emit(raw[start:i])
                prev_token = "value"
                last_kw_paren = False
                continue

            if ch == "(":
                paren_ctrl_stack.append(last_kw_paren)
                last_kw_paren = False
                prev_token = "expr_start"
                emit("(")
                i += 1
                continue

            if ch == ")":
                was_ctrl = paren_ctrl_stack.pop() if paren_ctrl_stack else False
                last_kw_paren = False
                prev_token = "expr_start" if was_ctrl else "value"
                emit(")")
                i += 1
                continue

            if ch == "]":
                last_kw_paren = False
                prev_token = "value"
                emit("]")
                i += 1
                continue

            if i + 1 < n and raw[i:i + 2] in ("++", "--"):
                last_kw_paren = False
                emit(raw[i:i + 2])
                i += 2
                continue

            if i + 1 < n and raw[i:i + 2] == "=>":
                last_kw_paren = False
                prev_token = "expr_start"
                emit("=>")
                i += 2
                continue

            if ch == ".":
                last_kw_paren = False
                prev_token = "value"
                emit(".")
                i += 1
                continue

            last_kw_paren = False
            prev_token = "expr_start"
            emit(ch)
            i += 1

        ends_in_ml_lit = multiline_kind in ("triple_double", "triple_single") or len(template_stack) > 0
        in_ml_lit = starts_in_ml_lit or ends_in_ml_lit
        collapsed = None if (uncertain or in_ml_lit) else "".join(out)
        results.append({
            "collapsed": collapsed,
            "in_ml_lit": in_ml_lit,
            "starts_in_ml_lit": starts_in_ml_lit,
            "uncertain": uncertain,
        })

    return results

def detect_indent_transform(matched_lines, target_lines):
    pairs = []
    for f_rec, t_line in zip(matched_lines, target_lines):
        if not trim_line(t_line):
            continue
        pairs.append((leading_indent(strip_bom(f_rec[4])), leading_indent(strip_bom(t_line))))
    if not pairs or all(fi == ti for fi, ti in pairs):
        return ("identical", "", "")
    f0, t0 = pairs[0]
    if len(f0) > len(t0) and f0.endswith(t0):
        delta = f0[:len(f0) - len(t0)]
        if delta and all(fi == delta + ti for fi, ti in pairs):
            return ("add", delta, "")
    if len(t0) > len(f0) and t0.endswith(f0):
        delta = t0[:len(t0) - len(f0)]
        if delta and all(ti == delta + fi for fi, ti in pairs):
            return ("remove", delta, "")
    if all(fi == f0 and ti == t0 for fi, ti in pairs):
        return ("replace", t0, f0)
    return ("non_uniform", "", "")

def validate_window_safety(file_lines, file_scans, target_lines, target_scans, a, b, profile):
    matched = file_lines[a:b + 1]
    for k in range(len(target_lines)):
        f_scan = file_scans[a + k]
        t_scan = target_scans[k]
        if f_scan["in_ml_lit"] or f_scan["uncertain"] or t_scan["in_ml_lit"] or t_scan["uncertain"]:
            if strip_bom(matched[k][4]) != strip_bom(target_lines[k]):
                return False, "whitespace inside a multiline literal or uncertain syntax differs", None
    transform = detect_indent_transform(matched, target_lines)
    if transform[0] == "non_uniform":
        return False, "relative indentation across lines differs", None
    if profile["indent_sensitive"] and transform[0] != "identical":
        return False, "leading indentation differs in an indentation-sensitive file", None
    return True, None, transform

def apply_indent_transform(lines, transform, profile):
    kind, p1, p2 = transform
    if kind == "identical":
        return list(lines)
    if kind == "non_uniform":
        return None
    new_scans = scan_lines_literal_safe(lines, profile)
    if any(s["starts_in_ml_lit"] for s in new_scans):
        return None
    if kind == "add":
        return ["" if not l.strip() else p1 + l for l in lines]
    if kind == "remove":
        non_empty = [l for l in lines if l.strip()]
        if not all(l.startswith(p1) for l in non_empty):
            return None
        return ["" if not l.strip() else l[len(p1):] for l in lines]
    non_empty = [l for l in lines if l.strip()]
    if not all(l.startswith(p1) for l in non_empty):
        return None
    return ["" if not l.strip() else p2 + l[len(p1):] for l in lines]

def format_fallback(text, matched_lines, target_lines, target_has_nl, new_s, file_eol, transform, profile):
    last = matched_lines[-1]
    preserve_bom = matched_lines[0][1] == 0 and text.startswith("\\ufeff") and not new_s.startswith("\\ufeff")
    if len(new_s) == 0:
        return (target_has_nl and last[5] != ""), ("\\ufeff" if preserve_bom else "")
    new_lines, new_has_nl = split_target(new_s)
    adjusted = apply_indent_transform(new_lines, transform, profile)
    if adjusted is None:
        return None
    joined = file_eol.join(adjusted)
    if preserve_bom:
        joined = "\\ufeff" + joined
    if target_has_nl and new_has_nl:
        inc_eol = last[5] != ""
        return inc_eol, joined + (last[5] if inc_eol else file_eol)
    if not target_has_nl and new_has_nl:
        return False, joined + file_eol
    return False, joined

def format_window_snippet(file_lines, a, b, file_label):
    end_idx = min(len(file_lines) - 1, a + 19, b)
    s_num = file_lines[a][0]
    e_num = file_lines[end_idx][0]
    width = len(str(e_num))
    out = [f"Closest matching lines in {file_label} (lines {fmt_range(s_num, e_num)}):"]
    total_chars = len(out[0])
    for i in range(a, end_idx + 1):
        rec = file_lines[i]
        txt = rec[4] if len(rec[4]) <= 140 else rec[4][:140] + "\\u2026"
        line_str = f"  {str(rec[0]).rjust(width)} | {txt}"
        if total_chars + len(line_str) + 1 > 2400:
            break
        out.append(line_str)
        total_chars += len(line_str) + 1
    return "\\n".join(out)

def tokenize(text):
    return {tok for tok in re.split(r"[^a-z0-9_]+", text.lower()) if len(tok) >= 2}

def line_sim(f_text, t_text):
    ft = trim_line(f_text)
    tt = trim_line(t_text)
    if not ft and not tt:
        return 0.5
    if not ft or not tt:
        return 0.0
    if ft == tt:
        return 1.0
    fc = collapse_ws(f_text)
    tc = collapse_ws(t_text)
    if fc == tc:
        return 0.9
    ftoks = tokenize(fc)
    ttoks = tokenize(tc)
    if not ftoks or not ttoks:
        return 0.0
    shared = ftoks & ttoks
    if not shared:
        return 0.0
    longest = max(len(t) for t in shared)
    jaccard = len(shared) / len(ftoks | ttoks)
    if len(shared) >= 2 or longest >= 6:
        return min(0.75, jaccard * 0.75 + (0.1 if len(shared) >= 2 else 0.0))
    return jaccard * 0.5 if jaccard >= 0.5 else 0.0

def closest_hint(file_lines, old_s, file_label):
    if not file_lines:
        return None
    target_lines, _ = split_target(old_s)
    non_empty = [(idx, trim_line(l), collapse_ws(l)) for idx, l in enumerate(target_lines) if trim_line(l)]
    if not non_empty:
        return None
    has_sub = any(len(e[1]) >= 3 for e in non_empty)
    seeds = [e for e in non_empty if len(e[1]) >= 3] if has_sub else non_empty
    candidates = set()
    exact_hit = False
    for tidx, ttrim, tcol in seeds:
        for fi, frec in enumerate(file_lines):
            if trim_line(frec[4]) == ttrim or collapse_ws(frec[4]) == tcol:
                exact_hit = True
                candidates.add(max(0, min(fi - tidx, len(file_lines) - 1)))
    if not candidates:
        best_anchor = max(seeds, key=lambda e: len(e[1]))
        ranked = []
        for fi, frec in enumerate(file_lines):
            sc = line_sim(frec[4], best_anchor[1])
            if sc >= 0.4:
                ranked.append((sc, fi))
        ranked.sort(key=lambda item: (-item[0], item[1]))
        for _, fi in ranked[:5]:
            candidates.add(max(0, min(fi - best_anchor[0], len(file_lines) - 1)))
    if not candidates:
        return None
    win_size = max(1, len(target_lines))
    first_ne = non_empty[0]
    best_start = -1
    best_score = -1.0
    for start in sorted(candidates):
        score_sum = 0.0
        compared = 0
        for k in range(win_size):
            if start + k >= len(file_lines):
                break
            tl = target_lines[k]
            if not trim_line(tl):
                continue
            compared += 1
            score_sum += line_sim(file_lines[start + k][4], tl)
        if compared == 0:
            continue
        avg = score_sum / compared
        f_idx = start + first_ne[0]
        if f_idx < len(file_lines) and collapse_ws(file_lines[f_idx][4]) == first_ne[2]:
            avg += 0.15
        if avg > best_score:
            best_score = avg
            best_start = start
    if best_start < 0 or (not exact_hit and best_score < 0.4):
        return None
    disp_count = min(8, max(win_size, 3), len(file_lines) - best_start)
    end_idx = min(len(file_lines) - 1, best_start + disp_count - 1)
    s_num = file_lines[best_start][0]
    e_num = file_lines[end_idx][0]
    width = len(str(e_num))
    out = [f"Closest matching lines in {file_label} (lines {fmt_range(s_num, e_num)}):"]
    total_chars = len(out[0])
    for i in range(best_start, end_idx + 1):
        rec = file_lines[i]
        txt = rec[4] if len(rec[4]) <= 140 else rec[4][:140] + "\\u2026"
        line_str = f"  {str(rec[0]).rjust(width)} | {txt}"
        if total_chars + len(line_str) + 1 > 700:
            break
        out.append(line_str)
        total_chars += len(line_str) + 1
    return "\\n".join(out) if len(out) > 1 else None

ranges = []
for idx, edit in enumerate(edits, 1):
    old_s = edit["oldString"]
    new_s = edit["newString"]
    replace_all = bool(edit.get("replaceAll", False))
    crlf_count = content.count("\\r\\n")
    lf_only_count = content.count("\\n") - crlf_count
    file_uses_crlf = crlf_count > 0 and crlf_count >= lf_only_count
    file_eol = "\\r\\n" if file_uses_crlf else "\\n"

    # Tier 1: Exact match (with CRLF/LF adaptation)
    eff_old = old_s
    eff_new = new_s
    exact_spans = find_exact_spans(content, eff_old)
    if not exact_spans and file_uses_crlf and "\\n" in eff_old and "\\r\\n" not in eff_old:
        crlf_old = to_crlf(eff_old)
        crlf_spans = find_exact_spans(content, crlf_old)
        if crlf_spans:
            eff_old = crlf_old
            eff_new = to_crlf(eff_new)
            exact_spans = crlf_spans
    elif not exact_spans and not file_uses_crlf and "\\r\\n" in eff_old:
        lf_old = to_lf(eff_old)
        lf_spans = find_exact_spans(content, lf_old)
        if lf_spans:
            eff_old = lf_old
            eff_new = to_lf(eff_new)
            exact_spans = lf_spans
    elif exact_spans and file_uses_crlf and "\\n" in eff_new and "\\r\\n" not in eff_new:
        eff_new = to_crlf(eff_new)
    elif exact_spans and not file_uses_crlf and lf_only_count > 0 and "\\r\\n" in eff_new:
        eff_new = to_lf(eff_new)

    if exact_spans:
        if len(exact_spans) > 1 and not replace_all:
            line_pairs = [(s[2], s[3]) for s in exact_spans]
            print(f"Edit #{idx} failed: old_string matched {len(exact_spans)} places in {path} (lines {fmt_lines(line_pairs)}). Include 1-2 surrounding lines to make it unique, or pass replace_all: true.")
            sys.exit(4)
        first_span = exact_spans[0]
        start_line = first_span[2]
        end_line = start_line + eff_new.count("\\n")
        ranges.append(fmt_range(start_line, end_line))
        if replace_all:
            content = content.replace(eff_old, eff_new)
        else:
            content = content[:first_span[0]] + eff_new + content[first_span[1]:]
        continue

    # Tier 2: Line-trimmed match
    file_lines = index_lines(content)
    target_lines, target_has_nl = split_target(old_s)
    m = len(target_lines)
    profile = resolve_language_profile(path, [r[4] for r in file_lines])
    file_scans = scan_lines_literal_safe([r[4] for r in file_lines], profile)
    target_scans = scan_lines_literal_safe(target_lines, profile)
    declined_candidate = None
    trimmed_target = [trim_line(l) for l in target_lines]
    trimmed_wins = []
    if m > 0 and len(file_lines) >= m and any(trimmed_target):
        for i in range(len(file_lines) - m + 1):
            if all(trim_line(file_lines[i + k][4]) == trimmed_target[k] for k in range(m)):
                trimmed_wins.append((i, i + m - 1))
    if len(trimmed_wins) > 1:
        line_pairs = [(file_lines[a][0], file_lines[b][0]) for a, b in trimmed_wins]
        print(f"Edit #{idx} failed: old_string matched {len(trimmed_wins)} places in {path} after ignoring leading/trailing whitespace (lines {fmt_lines(line_pairs)}). Include 1-2 surrounding lines to make it unique.")
        sys.exit(4)
    if len(trimmed_wins) == 1:
        a, b = trimmed_wins[0]
        ok_safe, reason, transform = validate_window_safety(file_lines, file_scans, target_lines, target_scans, a, b, profile)
        if not ok_safe:
            snippet = format_window_snippet(file_lines, a, b, path)
            print(f"Edit #{idx} failed: old_string was not found in {path} (declined fuzzy match because {reason}; retry with the exact source lines).\\n{snippet}")
            sys.exit(3)
        matched = file_lines[a:b + 1]
        formatted = format_fallback(content, matched, target_lines, target_has_nl, new_s, file_eol, transform, profile)
        if formatted is None:
            snippet = format_window_snippet(file_lines, a, b, path)
            print(f"Edit #{idx} failed: old_string was not found in {path} (declined fuzzy match because replacement indentation cannot be applied safely; retry with the exact source lines).\\n{snippet}")
            sys.exit(3)
        inc_eol, repl = formatted
        start_idx = matched[0][1]
        end_idx = matched[-1][3] if (inc_eol and matched[-1][5] != "") else matched[-1][2]
        start_line = matched[0][0]
        added_nl = (repl[:-1] if (inc_eol and repl.endswith("\\n")) else repl).count("\\n")
        ranges.append(fmt_range(start_line, start_line + added_nl))
        content = content[:start_idx] + repl + content[end_idx:]
        continue

    # Tier 3: Block-anchor / literal-safe whitespace-collapsed match (targets >= 3 lines)
    anchor_wins = []
    declined_anchor_wins = []
    if m >= 3 and len(file_lines) >= m:
        ne_idxs = [k for k in range(m) if trimmed_target[k]]
        if len(ne_idxs) >= 2 and ne_idxs[-1] > ne_idxs[0]:
            f_ne, l_ne = ne_idxs[0], ne_idxs[-1]
            f_anc, l_anc = trimmed_target[f_ne], trimmed_target[l_ne]
            col_target = [collapse_ws(l) for l in target_lines]
            for i in range(len(file_lines) - m + 1):
                if trim_line(file_lines[i + f_ne][4]) != f_anc:
                    continue
                if trim_line(file_lines[i + l_ne][4]) != l_anc:
                    continue
                ok_safe = True
                ok_raw = True
                for k in range(m):
                    if k == f_ne or k == l_ne:
                        continue
                    f_text = file_lines[i + k][4]
                    t_text = target_lines[k]
                    if k < f_ne or k > l_ne:
                        if trim_line(f_text):
                            ok_safe = False
                            ok_raw = False
                            break
                        continue
                    if collapse_ws(f_text) != col_target[k]:
                        ok_safe = False
                        ok_raw = False
                        break
                    f_scan = file_scans[i + k]
                    t_scan = target_scans[k]
                    if f_scan["in_ml_lit"] or f_scan["uncertain"] or t_scan["in_ml_lit"] or t_scan["uncertain"]:
                        if strip_bom(f_text) != strip_bom(t_text):
                            ok_safe = False
                    elif f_scan["collapsed"] is None or t_scan["collapsed"] is None or f_scan["collapsed"] != t_scan["collapsed"]:
                        ok_safe = False
                if ok_safe:
                    anchor_wins.append((i, i + m - 1))
                elif ok_raw:
                    declined_anchor_wins.append((i, i + m - 1))
    if len(anchor_wins) > 1:
        line_pairs = [(file_lines[a][0], file_lines[b][0]) for a, b in anchor_wins]
        print(f"Edit #{idx} failed: old_string matched {len(anchor_wins)} places in {path} via block-anchor whitespace matching (lines {fmt_lines(line_pairs)}). Include 1-2 surrounding lines to make it unique.")
        sys.exit(4)
    if len(anchor_wins) == 1:
        a, b = anchor_wins[0]
        ok_safe, reason, transform = validate_window_safety(file_lines, file_scans, target_lines, target_scans, a, b, profile)
        if not ok_safe:
            declined_candidate = (reason, a, b)
        else:
            matched = file_lines[a:b + 1]
            formatted = format_fallback(content, matched, target_lines, target_has_nl, new_s, file_eol, transform, profile)
            if formatted is None:
                declined_candidate = ("replacement indentation cannot be applied safely", a, b)
            else:
                inc_eol, repl = formatted
                start_idx = matched[0][1]
                end_idx = matched[-1][3] if (inc_eol and matched[-1][5] != "") else matched[-1][2]
                start_line = matched[0][0]
                added_nl = (repl[:-1] if (inc_eol and repl.endswith("\\n")) else repl).count("\\n")
                ranges.append(fmt_range(start_line, start_line + added_nl))
                content = content[:start_idx] + repl + content[end_idx:]
                continue
    elif declined_anchor_wins:
        a, b = declined_anchor_wins[0]
        declined_candidate = ("whitespace inside a string, template, or regex literal (or uncertain syntax) differs", a, b)

    if declined_candidate is not None:
        reason, a, b = declined_candidate
        snippet = format_window_snippet(file_lines, a, b, path)
        print(f"Edit #{idx} failed: old_string was not found in {path} (declined fuzzy match because {reason}; retry with the exact source lines).\\n{snippet}")
        sys.exit(3)

    hint = closest_hint(file_lines, old_s, path)
    if hint:
        print(f"Edit #{idx} failed: old_string was not found in {path}.\\n{hint}")
    else:
        print(f"Edit #{idx} failed: old_string was not found in {path}. Read the file again and match the exact text.")
    sys.exit(3)

encoded = content.encode("utf-8")
if len(encoded) > max_bytes:
    print("Resulting file exceeds the 1 MB limit.")
    sys.exit(5)

assert_safe_write_path(path)
try:
    write_fd = os.open(path, os.O_WRONLY | os.O_TRUNC | no_follow)
    with os.fdopen(write_fd, "w", encoding="utf-8", newline="") as fh:
        fh.write(content)
except OSError as exc:
    print(f"Refusing to write {path}: {exc}")
    sys.exit(13)

edit_word = "edit" if len(edits) == 1 else "edits"
print(f"Updated {path} ({len(edits)} {edit_word}, lines {', '.join(ranges)}).")
`.trim();

export const PYTHON_GLOB_SCRIPT = `
import json, os, re, subprocess, sys

payload = json.loads(sys.stdin.read())
pattern = payload["pattern"]
while pattern.startswith("./"):
    pattern = pattern[2:]
scope = payload.get("path", ".")
max_results = int(payload.get("maxResults", 200))
ignored_names = {entry.rstrip("/") for entry in payload.get("ignored", []) if not entry.startswith("*")}
root_real = os.path.realpath(".")

def is_git_segment(seg):
    lower = seg.lower().rstrip(". ")
    return lower in (".git", "git~1")

def is_within_root_non_git(real_path):
    if real_path != root_real and not real_path.startswith(root_real + os.sep):
        return False
    rel_real = os.path.relpath(real_path, root_real).replace("\\\\", "/")
    if rel_real != "." and any(is_git_segment(s) for s in rel_real.split("/")):
        return False
    return True

def validate_read_path(rel_path):
    if rel_path == ".":
        return True
    clean = rel_path.replace("\\\\", "/")
    if not clean or clean.startswith("/") or ".." in clean.split("/"):
        return False
    parts = [p for p in clean.split("/") if p and p != "."]
    if not parts or any(is_git_segment(p) for p in parts):
        return False
    cur = "."
    for part in parts:
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            if not os.path.exists(cur):
                return False
            if not is_within_root_non_git(os.path.realpath(cur)):
                return False
            continue
        if not os.path.exists(cur):
            return False
        if not is_within_root_non_git(os.path.realpath(cur)):
            return False
    return True

if scope != ".":
    if not validate_read_path(scope):
        print(f"Refusing to glob outside workspace or into .git: {scope}")
        sys.exit(13)

def glob_to_regex(pat):
    i = 0
    n = len(pat)
    out = ["^"]
    while i < n:
        ch = pat[i]
        if ch == "*":
            if i + 1 < n and pat[i + 1] == "*":
                if i + 2 < n and pat[i + 2] == "/":
                    out.append("(?:.*/)?")
                    i += 3
                else:
                    out.append(".*")
                    i += 2
            else:
                out.append("[^/]*")
                i += 1
        elif ch == "?":
            out.append("[^/]")
            i += 1
        elif ch == "[":
            j = i + 1
            if j < n and pat[j] in ("!", "^"):
                j += 1
            if j < n and pat[j] == "]":
                j += 1
            while j < n and pat[j] != "]":
                j += 1
            if j >= n:
                out.append(re.escape(ch))
                i += 1
            else:
                inner = pat[i + 1:j]
                if inner.startswith("!"):
                    inner = "^" + inner[1:]
                out.append("[" + inner + "]")
                i = j + 1
        else:
            out.append(re.escape(ch))
            i += 1
    out.append("$")
    return re.compile("".join(out))

rx = glob_to_regex(pattern)
candidates = []
proc = subprocess.run(
    ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", scope],
    stdout=subprocess.PIPE,
    stderr=subprocess.DEVNULL,
)
if proc.returncode == 0:
    candidates = [item.decode("utf-8", "surrogateescape") for item in proc.stdout.split(b"\\x00") if item]
else:
    root_dir = "." if scope == "." else scope
    for dirpath, dirnames, filenames in os.walk(root_dir):
        dirnames[:] = [
            d for d in dirnames
            if not is_git_segment(d)
            and d not in ignored_names
            and not os.path.islink(os.path.join(dirpath, d))
        ]
        for fname in filenames:
            full = os.path.join(dirpath, fname)
            rel = os.path.relpath(full, ".").replace("\\\\", "/")
            candidates.append(rel)

prefix = "" if scope == "." else scope.rstrip("/") + "/"
matched = []
seen = set()
for rel in sorted(candidates):
    if rel in seen:
        continue
    seen.add(rel)
    if not validate_read_path(rel):
        continue
    rel_to_scope = rel[len(prefix):] if prefix and rel.startswith(prefix) else rel
    if rx.match(rel) or rx.match(rel_to_scope):
        matched.append(rel)
        if len(matched) >= max_results:
            break

for item in matched:
    print(item)
`.trim();

export const PYTHON_READ_RULES_SCRIPT = `
import json, os, sys

payload = json.loads(sys.stdin.read())
paths = payload.get("paths", [])
remaining = int(payload.get("maxTotalBytes", 32768))
root_real = os.path.realpath(".")
rules = []

for rel in paths:
    if remaining <= 0:
        break
    if not isinstance(rel, str) or not rel or rel.startswith("/") or ".." in rel.split("/"):
        continue
    cur = "."
    safe = True
    parts = [p for p in rel.split("/") if p]
    for part in parts:
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            safe = False
            break
    if not safe or not os.path.isfile(cur):
        continue
    target_real = os.path.realpath(cur)
    if target_real != root_real and not target_real.startswith(root_real + os.sep):
        continue
    try:
        with open(cur, "rb") as fh:
            raw = fh.read(remaining + 1)
    except OSError:
        continue
    truncated = len(raw) > remaining
    if truncated:
        raw = raw[:remaining]
    text = raw.decode("utf-8", errors="replace").strip()
    if not text:
        continue
    encoded = text.encode("utf-8")
    rules.append({
        "relativePath": rel,
        "content": text,
        "bytes": len(encoded),
        "truncated": truncated,
    })
    remaining = max(0, remaining - len(encoded))

print(json.dumps({"rules": rules}))
`.trim();
