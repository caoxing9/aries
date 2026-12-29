//! Canonical diff construction, line counting, and clipping for file edits and
//! writes across every provider (`claude`, `codex`, `gemini`, `antigravity`,
//! and imported history).
//!
//! Providers report file changes in incompatible shapes: ACP sends full before
//! and after file contents (`oldText`/`newText`), Claude Code sends local
//! snippets (`old_string`/`new_string`) followed by `structuredPatch` hunks,
//! and Codex sends unified diffs or raw file contents for `add`/`delete`.
//! Normalizing every `edit`/`write` detail here guarantees:
//! - `addedLines` and `removedLines` are always exact, computed on the full
//!   unclipped content/diff before truncation.
//! - `unifiedDiff` holds only the real changed hunks (with context), clipped to
//!   [`KEPT`], instead of persisting multi-megabyte full-file copies.

use serde_json::{Value, json};

/// A tool's output or diff is kept to this many bytes: the agent has the whole
/// of it, and a timeline row is for reading.
pub(crate) const KEPT: usize = 60_000;

/// Context lines kept around each changed hunk in generated unified diffs.
const CONTEXT: usize = 3;

/// Upper bound on Myers edit distance for the middle (post-prefix/suffix)
/// region before falling back to replacing that region wholesale.
const MYERS_MAX_D: usize = 2000;

pub(crate) fn needs_clip(text: &str) -> bool {
    text.len() > KEPT && !(text.ends_with('…') && text.len() <= KEPT + '…'.len_utf8())
}

pub(crate) fn clip(text: &str) -> String {
    if !needs_clip(text) {
        return text.to_owned();
    }
    format!("{}…", &text[..text.floor_char_boundary(KEPT)])
}

/// Splits text into logical lines: `""` is 0 lines, `"a\n"` is 1 line,
/// `"a\nb\n"` is 2 lines, CRLF endings are normalized to LF.
pub(crate) fn split_lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let trimmed = text.strip_suffix('\n').unwrap_or(text);
    trimmed
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect()
}

/// Exact number of lines in `text` (POSIX-aware: trailing `\n` does not add an
/// extra empty line).
pub(crate) fn line_count(text: &str) -> u64 {
    split_lines(text).len() as u64
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Op {
    Equal(usize, usize),
    Delete(usize),
    Insert(usize),
}

/// Myers O(ND) shortest edit script over `a` and `b` (indices are relative to
/// `a` and `b`). Falls back to deleting all of `a` then inserting all of `b`
/// if the edit distance exceeds [`MYERS_MAX_D`].
fn myers(a: &[&str], b: &[&str]) -> Vec<Op> {
    let n = a.len();
    let m = b.len();
    if n == 0 {
        return (0..m).map(Op::Insert).collect();
    }
    if m == 0 {
        return (0..n).map(Op::Delete).collect();
    }
    let max_d = (n + m).min(MYERS_MAX_D);
    let off = max_d as isize;
    let mut v = vec![0i32; 2 * max_d + 1];
    // At step `d`, only diagonals `k = -d, -d+2, ..., d` (`d + 1` entries)
    // are live, keeping memory O(d^2 / 2) in i32.
    let mut trace: Vec<Vec<i32>> = Vec::new();

    let mut found_d = None;
    'outer: for d in 0..=max_d {
        let d_i = d as isize;
        let mut snap = vec![0i32; d + 1];
        let mut k = -d_i;
        while k <= d_i {
            let mut x = if d == 0 {
                0
            } else if k == -d_i
                || (k != d_i && v[(k - 1 + off) as usize] < v[(k + 1 + off) as usize])
            {
                v[(k + 1 + off) as usize]
            } else {
                v[(k - 1 + off) as usize] + 1
            };
            let mut y = x - k as i32;
            while (x as usize) < n && (y as usize) < m && a[x as usize] == b[y as usize] {
                x += 1;
                y += 1;
            }
            v[(k + off) as usize] = x;
            snap[((k + d_i) / 2) as usize] = x;
            if (x as usize) == n && (y as usize) == m {
                trace.push(snap);
                found_d = Some(d);
                break 'outer;
            }
            k += 2;
        }
        trace.push(snap);
    }

    let Some(final_d) = found_d else {
        let mut fallback = Vec::with_capacity(n + m);
        fallback.extend((0..n).map(Op::Delete));
        fallback.extend((0..m).map(Op::Insert));
        return fallback;
    };

    let mut ops = Vec::with_capacity(n.max(m) + final_d);
    let mut x = n as i32;
    let mut y = m as i32;
    for d in (1..=final_d).rev() {
        let d_i = d as isize;
        let k = (x - y) as isize;
        let prev = &trace[d - 1];
        let prev_v = |kk: isize| prev[((kk + (d_i - 1)) / 2) as usize];
        let prev_k = if k == -d_i || (k != d_i && prev_v(k - 1) < prev_v(k + 1)) {
            k + 1
        } else {
            k - 1
        };
        let prev_x = prev_v(prev_k);
        let mid_x = if prev_k == k + 1 { prev_x } else { prev_x + 1 };
        let mid_y = mid_x - k as i32;
        while x > mid_x && y > mid_y {
            x -= 1;
            y -= 1;
            ops.push(Op::Equal(x as usize, y as usize));
        }
        if prev_k == k + 1 {
            y -= 1;
            ops.push(Op::Insert(y as usize));
        } else {
            x -= 1;
            ops.push(Op::Delete(x as usize));
        }
    }
    while x > 0 && y > 0 {
        x -= 1;
        y -= 1;
        ops.push(Op::Equal(x as usize, y as usize));
    }
    ops.reverse();
    ops
}

/// Computes a standard unified diff (with 3 lines of context and `@@` hunk
/// headers) and exact `(added, removed)` line counts between `old` and `new`.
pub(crate) fn unified_diff(old: &str, new: &str) -> (String, u64, u64) {
    let a = split_lines(old);
    let b = split_lines(new);

    let mut prefix = 0;
    while prefix < a.len() && prefix < b.len() && a[prefix] == b[prefix] {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix + prefix < a.len()
        && suffix + prefix < b.len()
        && a[a.len() - 1 - suffix] == b[b.len() - 1 - suffix]
    {
        suffix += 1;
    }

    let a_mid = &a[prefix..a.len() - suffix];
    let b_mid = &b[prefix..b.len() - suffix];
    if a_mid.is_empty() && b_mid.is_empty() {
        return (String::new(), 0, 0);
    }

    let mid_ops = myers(a_mid, b_mid);

    // Build the full edit script only around the middle region plus at most
    // CONTEXT lines from prefix and suffix so huge unchanged files stay tiny.
    let lead_keep = prefix.min(CONTEXT);
    let tail_keep = suffix.min(CONTEXT);
    let base_a = prefix - lead_keep;
    let base_b = prefix - lead_keep;
    let mut ops = Vec::with_capacity(lead_keep + mid_ops.len() + tail_keep);
    for i in 0..lead_keep {
        ops.push(Op::Equal(base_a + i, base_b + i));
    }
    let mut added = 0u64;
    let mut removed = 0u64;
    for op in mid_ops {
        match op {
            Op::Equal(i, j) => ops.push(Op::Equal(prefix + i, prefix + j)),
            Op::Delete(i) => {
                removed += 1;
                ops.push(Op::Delete(prefix + i));
            }
            Op::Insert(j) => {
                added += 1;
                ops.push(Op::Insert(prefix + j));
            }
        }
    }
    let suf_a = a.len() - suffix;
    let suf_b = b.len() - suffix;
    for i in 0..tail_keep {
        ops.push(Op::Equal(suf_a + i, suf_b + i));
    }

    // Group non-equal ops into hunks separated by more than `2 * CONTEXT`
    // consecutive equal lines.
    let mut diff = String::new();
    let mut idx = 0;
    let mut anchor_idx = 0;
    let mut old_anchor = base_a;
    let mut new_anchor = base_b;
    while idx < ops.len() {
        if matches!(ops[idx], Op::Equal(_, _)) {
            idx += 1;
            continue;
        }
        let hunk_start = idx.saturating_sub(CONTEXT);
        let mut hunk_end = idx + 1;
        let mut cursor = hunk_end;
        while cursor < ops.len() {
            if !matches!(ops[cursor], Op::Equal(_, _)) {
                hunk_end = cursor + 1;
                cursor += 1;
            } else {
                let mut eq_run = 0;
                while cursor + eq_run < ops.len() && matches!(ops[cursor + eq_run], Op::Equal(_, _))
                {
                    eq_run += 1;
                }
                if cursor + eq_run < ops.len() && eq_run <= CONTEXT * 2 {
                    cursor += eq_run;
                } else {
                    hunk_end = (cursor + CONTEXT).min(ops.len());
                    break;
                }
            }
        }
        if cursor >= ops.len() {
            hunk_end = (hunk_end + CONTEXT).min(ops.len());
        }

        let slice = &ops[hunk_start..hunk_end];
        let mut old_count = 0usize;
        let mut new_count = 0usize;
        for &op in slice {
            match op {
                Op::Equal(_, _) => {
                    old_count += 1;
                    new_count += 1;
                }
                Op::Delete(_) => old_count += 1,
                Op::Insert(_) => new_count += 1,
            }
        }
        // Advance 0-based anchor coordinates incrementally (O(N) total across all hunks).
        while anchor_idx < hunk_start {
            match ops[anchor_idx] {
                Op::Equal(_, _) => {
                    old_anchor += 1;
                    new_anchor += 1;
                }
                Op::Delete(_) => old_anchor += 1,
                Op::Insert(_) => new_anchor += 1,
            }
            anchor_idx += 1;
        }
        let old_start = if old_count == 0 {
            old_anchor
        } else {
            old_anchor + 1
        };
        let new_start = if new_count == 0 {
            new_anchor
        } else {
            new_anchor + 1
        };
        use std::fmt::Write;
        let _ = writeln!(
            diff,
            "@@ -{old_start},{old_count} +{new_start},{new_count} @@"
        );
        for &op in slice {
            match op {
                Op::Equal(i, _) => {
                    diff.push(' ');
                    diff.push_str(a[i]);
                    diff.push('\n');
                }
                Op::Delete(i) => {
                    diff.push('-');
                    diff.push_str(a[i]);
                    diff.push('\n');
                }
                Op::Insert(j) => {
                    diff.push('+');
                    diff.push_str(b[j]);
                    diff.push('\n');
                }
            }
        }
        idx = hunk_end;
    }

    (diff, added, removed)
}

/// Parses `@@ -a(,b)? +c(,d)? @@` returning `(old_lines, new_lines)`.
/// Omitted counts default to `1` per the unified diff specification.
fn parse_hunk_header(line: &str) -> Option<(u64, u64)> {
    let rest = line.strip_prefix("@@ ")?;
    let body = rest.split(" @@").next()?;
    let mut parts = body.split_whitespace();
    let old_part = parts.next()?.strip_prefix('-')?;
    let new_part = parts.next()?.strip_prefix('+')?;
    let parse_count = |part: &str| -> Option<u64> {
        match part.split_once(',') {
            Some((_, count)) => count.parse().ok(),
            None => part.parse::<u64>().ok().map(|_| 1),
        }
    };
    Some((parse_count(old_part)?, parse_count(new_part)?))
}

fn is_diff_file_header(line: &str) -> bool {
    line.starts_with("--- ")
        || line.starts_with("+++ ")
        || line == "---"
        || line == "+++"
        || line.starts_with("diff --git ")
        || line.starts_with("index ")
        || line.starts_with("=== ")
}

/// Whether `text` looks like a unified diff rather than raw file contents.
pub(crate) fn looks_like_unified_diff(text: &str) -> bool {
    let mut has_diff_marker = false;
    for line in split_lines(text) {
        if line.starts_with("@@ ")
            || line == "@@"
            || line.starts_with("diff --git ")
            || line.starts_with("--- ")
            || line.starts_with("+++ ")
        {
            has_diff_marker = true;
            break;
        }
    }
    has_diff_marker
}

/// Hunk-aware line counter for unified diffs. Tracks remaining old/new lines
/// inside `@@ -a,b +c,d @@` hunks so code lines like `+++i;` or `----` are
/// counted accurately while `--- a/file` / `+++ b/file` headers outside hunks
/// are ignored.
pub(crate) fn count_unified_diff(diff: &str) -> (u64, u64) {
    let mut added = 0u64;
    let mut removed = 0u64;
    let mut old_rem = 0u64;
    let mut new_rem = 0u64;
    let mut saw_hunk = false;
    let mut in_uncounted_hunk = false;

    for line in split_lines(diff) {
        if line.starts_with("diff --git ") {
            old_rem = 0;
            new_rem = 0;
            in_uncounted_hunk = false;
            continue;
        }
        if old_rem > 0 || new_rem > 0 {
            if line.starts_with('\\') {
                continue;
            }
            if line.starts_with('+') {
                added += 1;
                new_rem = new_rem.saturating_sub(1);
            } else if line.starts_with('-') {
                removed += 1;
                old_rem = old_rem.saturating_sub(1);
            } else {
                old_rem = old_rem.saturating_sub(1);
                new_rem = new_rem.saturating_sub(1);
            }
            continue;
        }

        if line.starts_with("@@") {
            saw_hunk = true;
            if let Some((old_lines, new_lines)) = parse_hunk_header(line) {
                old_rem = old_lines;
                new_rem = new_lines;
                in_uncounted_hunk = false;
            } else {
                in_uncounted_hunk = true;
            }
            continue;
        }

        if in_uncounted_hunk || !saw_hunk {
            if line.starts_with('\\') || is_diff_file_header(line) {
                continue;
            }
            if line.starts_with('+') {
                added += 1;
            } else if line.starts_with('-') {
                removed += 1;
            }
        }
    }

    (added, removed)
}

/// Builds a unified diff string and exact `(added, removed)` line counts from
/// Claude Code's `structuredPatch` hunks before clipping.
pub(crate) fn from_hunks(hunks: &Value) -> Option<(String, u64, u64)> {
    let hunks = hunks.as_array().filter(|hunks| !hunks.is_empty())?;
    let mut diff = String::new();
    let mut added = 0u64;
    let mut removed = 0u64;
    for hunk in hunks {
        let number = |key: &str| hunk[key].as_u64().unwrap_or(0);
        diff.push_str(&format!(
            "@@ -{},{} +{},{} @@\n",
            number("oldStart"),
            number("oldLines"),
            number("newStart"),
            number("newLines")
        ));
        for line in hunk["lines"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if line.starts_with('+') {
                added += 1;
            } else if line.starts_with('-') {
                removed += 1;
            }
            diff.push_str(line);
            diff.push('\n');
        }
    }
    Some((diff, added, removed))
}

/// Canonical `write` detail for a newly written file: computes exact
/// `addedLines` before clipping `content`.
pub(crate) fn write_detail(path: Value, content: &str) -> Value {
    json!({
        "type": "write",
        "filePath": path,
        "content": clip(content),
        "addedLines": line_count(content),
        "removedLines": 0,
    })
}

pub(crate) fn write_from_add(path: Value, raw: &str) -> Value {
    if looks_like_unified_diff(raw) {
        let (added, removed) = count_unified_diff(raw);
        json!({
            "type": "write",
            "filePath": path,
            "unifiedDiff": clip(raw),
            "addedLines": added,
            "removedLines": removed,
        })
    } else {
        write_detail(path, raw)
    }
}

pub(crate) fn edit_from_blocks<'a>(
    path: Value,
    blocks: impl IntoIterator<Item = (&'a str, &'a str)>,
) -> Value {
    edit_from_file_blocks(path, blocks.into_iter().map(|(old, new)| (None, old, new)))
}

pub(crate) fn edit_from_file_blocks<'a>(
    path: Value,
    blocks: impl IntoIterator<Item = (Option<&'a str>, &'a str, &'a str)>,
) -> Value {
    let mut combined = String::new();
    let mut total_added = 0u64;
    let mut total_removed = 0u64;
    for (file_header, old, new) in blocks {
        let (chunk, added, removed) = unified_diff(old, new);
        total_added += added;
        total_removed += removed;
        if !chunk.is_empty() {
            if let Some(file_path) = file_header {
                combined.push_str(&format!("--- a/{file_path}\n+++ b/{file_path}\n"));
            }
            combined.push_str(&chunk);
        }
    }
    json!({
        "type": "edit",
        "filePath": path,
        "unifiedDiff": clip(&combined),
        "addedLines": total_added,
        "removedLines": total_removed,
    })
}

/// Canonical `edit` detail built from before/after texts (whether full-file
/// from ACP or local snippets from Claude Code). Persists only the clipped
/// `unifiedDiff` and exact pre-clip line counts.
pub(crate) fn edit_from_texts(path: Value, old: &str, new: &str) -> Value {
    let (diff, added, removed) = unified_diff(old, new);
    json!({
        "type": "edit",
        "filePath": path,
        "unifiedDiff": clip(&diff),
        "addedLines": added,
        "removedLines": removed,
    })
}

/// Canonical `edit` detail built from an already-formatted unified diff
/// (e.g., Codex `update` or Claude `structuredPatch`).
pub(crate) fn edit_from_diff(path: Value, diff: &str) -> Value {
    let (added, removed) = count_unified_diff(diff);
    json!({
        "type": "edit",
        "filePath": path,
        "unifiedDiff": clip(diff),
        "addedLines": added,
        "removedLines": removed,
    })
}

/// Canonical `edit` detail for a file deletion whose payload may be either a
/// unified diff or raw deleted file content (e.g. Codex `delete`).
pub(crate) fn edit_from_delete(path: Value, content_or_diff: &str) -> Value {
    if looks_like_unified_diff(content_or_diff) {
        edit_from_diff(path, content_or_diff)
    } else {
        edit_from_texts(path, content_or_diff, "")
    }
}

fn exceeds_budget(value: &Value, budget: usize) -> bool {
    fn measure(value: &Value, remaining: &mut usize) -> bool {
        let cost = match value {
            Value::Null => 4,
            Value::Bool(_) => 5,
            Value::Number(_) => 16,
            Value::String(s) => s.len().saturating_add(2),
            Value::Array(items) => {
                if *remaining < 2 {
                    return true;
                }
                *remaining -= 2;
                for item in items {
                    if measure(item, remaining) {
                        return true;
                    }
                }
                return false;
            }
            Value::Object(map) => {
                if *remaining < 2 {
                    return true;
                }
                *remaining -= 2;
                for (k, v) in map {
                    let key_cost = k.len().saturating_add(4);
                    if *remaining < key_cost {
                        return true;
                    }
                    *remaining -= key_cost;
                    if measure(v, remaining) {
                        return true;
                    }
                }
                return false;
            }
        };
        if *remaining < cost {
            return true;
        }
        *remaining -= cost;
        false
    }
    let mut remaining = budget;
    measure(value, &mut remaining)
}

fn clip_strings_in_value(value: &mut Value) {
    match value {
        Value::String(s) => {
            if s.len() > KEPT {
                *s = clip(s);
            }
        }
        Value::Array(items) => {
            for item in items {
                clip_strings_in_value(item);
            }
        }
        Value::Object(map) => {
            for v in map.values_mut() {
                clip_strings_in_value(v);
            }
        }
        _ => {}
    }
}

fn clip_payload_field(obj: &mut serde_json::Map<String, Value>, key: &str) {
    let Some(value) = obj.get_mut(key) else {
        return;
    };
    if !exceeds_budget(value, KEPT) {
        return;
    }
    match value {
        Value::String(s) => {
            *s = clip(s);
        }
        Value::Array(_) | Value::Object(_) => {
            clip_strings_in_value(value);
            if exceeds_budget(value, KEPT + 4096) {
                let serialized = value.to_string();
                *value = Value::String(clip(&serialized));
            }
        }
        _ => {}
    }
}

pub(crate) fn normalize_tool_detail(mut detail: Value) -> Value {
    let Some(obj) = detail.as_object_mut() else {
        return detail;
    };
    let kind = obj.get("type").and_then(Value::as_str).unwrap_or_default();
    let has_counts = obj.get("addedLines").and_then(Value::as_u64).is_some()
        && obj.get("removedLines").and_then(Value::as_u64).is_some();

    match kind {
        "edit" => {
            if let Some(diff) = obj
                .get("unifiedDiff")
                .and_then(Value::as_str)
                .map(str::to_owned)
            {
                if !has_counts {
                    let (added, removed) = count_unified_diff(&diff);
                    obj.insert("addedLines".into(), json!(added));
                    obj.insert("removedLines".into(), json!(removed));
                }
                if needs_clip(&diff) {
                    obj.insert("unifiedDiff".into(), json!(clip(&diff)));
                }
                obj.remove("oldString");
                obj.remove("newString");
            } else {
                let has_old = obj.get("oldString").and_then(Value::as_str).is_some();
                let has_new = obj.get("newString").and_then(Value::as_str).is_some();
                if has_old || has_new {
                    let old = obj
                        .get("oldString")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                    let new = obj
                        .get("newString")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                    let (diff, added, removed) = unified_diff(&old, &new);
                    obj.insert("unifiedDiff".into(), json!(clip(&diff)));
                    obj.insert("addedLines".into(), json!(added));
                    obj.insert("removedLines".into(), json!(removed));
                    obj.remove("oldString");
                    obj.remove("newString");
                }
            }
        }
        "write" => {
            if let Some(diff) = obj
                .get("unifiedDiff")
                .and_then(Value::as_str)
                .map(str::to_owned)
            {
                if !has_counts {
                    let (added, removed) = count_unified_diff(&diff);
                    obj.insert("addedLines".into(), json!(added));
                    obj.insert("removedLines".into(), json!(removed));
                }
                if needs_clip(&diff) {
                    obj.insert("unifiedDiff".into(), json!(clip(&diff)));
                }
            } else if let Some(content) = obj
                .get("content")
                .and_then(Value::as_str)
                .map(str::to_owned)
            {
                if !has_counts {
                    obj.insert("addedLines".into(), json!(line_count(&content)));
                    obj.insert("removedLines".into(), json!(0));
                }
                if needs_clip(&content) {
                    obj.insert("content".into(), json!(clip(&content)));
                }
            }
        }
        "shell" => {
            clip_payload_field(obj, "output");
        }
        "unknown" => {
            clip_payload_field(obj, "input");
            clip_payload_field(obj, "output");
        }
        _ => {}
    }
    detail
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_count_ignores_trailing_newline() {
        assert_eq!(line_count(""), 0);
        assert_eq!(line_count("a"), 1);
        assert_eq!(line_count("a\n"), 1);
        assert_eq!(line_count("a\nb"), 2);
        assert_eq!(line_count("a\nb\n"), 2);
        assert_eq!(line_count("a\r\nb\r\n"), 2);
        assert_eq!(line_count("a\n\n"), 2);
        assert_eq!(line_count("\n"), 1);
    }

    #[test]
    fn normalize_tool_detail_clips_shell_and_unknown_payloads() {
        let huge = "x".repeat(KEPT + 20_000);
        let shell = normalize_tool_detail(json!({
            "type": "shell",
            "command": "cat huge.log",
            "output": huge,
        }));
        let out = shell["output"].as_str().unwrap();
        assert!(out.ends_with('…'));
        assert!(out.len() <= KEPT + '…'.len_utf8());

        let unknown_str = normalize_tool_detail(json!({
            "type": "unknown",
            "input": {"skill": "audit", "payload": huge},
            "output": huge,
        }));
        assert_eq!(unknown_str["input"]["skill"], "audit");
        assert!(unknown_str["input"]["payload"].as_str().unwrap().len() <= KEPT + '…'.len_utf8());
        assert!(unknown_str["output"].as_str().unwrap().len() <= KEPT + '…'.len_utf8());

        let many: Vec<Value> = (0..10_000)
            .map(|i| json!({"item": i, "k": "abcdef"}))
            .collect();
        let unknown_arr = normalize_tool_detail(json!({
            "type": "unknown",
            "input": {"ok": true},
            "output": many,
        }));
        let clipped_arr = unknown_arr["output"].as_str().unwrap();
        assert!(clipped_arr.ends_with('…'));
        assert!(clipped_arr.len() <= KEPT + '…'.len_utf8());
        assert_eq!(unknown_arr["input"], json!({"ok": true}));
    }

    #[test]
    fn unified_diff_on_large_file_counts_only_changed_lines() {
        let mut old_lines: Vec<String> = (1..=1000).map(|i| format!("line {i}")).collect();
        let mut new_lines = old_lines.clone();
        new_lines[499] = "line 500 modified".into();
        new_lines.insert(500, "inserted line".into());
        old_lines.push(String::new());
        new_lines.push(String::new());
        let old = old_lines.join("\n");
        let new = new_lines.join("\n");

        let (diff, added, removed) = unified_diff(&old, &new);
        assert_eq!((added, removed), (2, 1));
        assert!(diff.contains("@@ -497,7 +497,8 @@\n"), "{diff}");
        assert!(
            diff.contains("-line 500\n+line 500 modified\n+inserted line\n"),
            "{diff}"
        );
        // Only the local hunk with 3 lines of context is emitted, not 1000 lines.
        assert!(diff.lines().count() < 15, "{diff}");
    }

    #[test]
    fn unified_diff_handles_noop_create_and_delete() {
        assert_eq!(unified_diff("a\nb\n", "a\nb\n"), (String::new(), 0, 0));

        let (added_diff, added, removed) = unified_diff("", "a\nb\n");
        assert_eq!((added, removed), (2, 0));
        assert_eq!(added_diff, "@@ -0,0 +1,2 @@\n+a\n+b\n");

        let (del_diff, added, removed) = unified_diff("a\nb\n", "");
        assert_eq!((added, removed), (0, 2));
        assert_eq!(del_diff, "@@ -1,2 +0,0 @@\n-a\n-b\n");
    }

    #[test]
    fn count_unified_diff_distinguishes_hunk_code_from_file_headers() {
        let diff = "\
--- a/foo.sql
+++ b/foo.sql
@@ -1,3 +1,3 @@
--- old sql comment
----
 same
+++counter;
+added
--- a/bar.md
+++ b/bar.md
@@ -1 +1 @@
----
++++
";
        assert_eq!(count_unified_diff(diff), (3, 3));
    }

    #[test]
    fn normalize_tool_detail_converts_old_and_new_and_preserves_preclip_counts() {
        let big = (1..=3000)
            .map(|i| format!("line {i} with padding to exceed sixty kilobytes easily"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(big.len() > KEPT);

        let write = normalize_tool_detail(json!({
            "type": "write",
            "filePath": "/w/big.txt",
            "content": big,
        }));
        assert_eq!(write["addedLines"], 3000);
        assert_eq!(write["removedLines"], 0);
        assert!(write["content"].as_str().unwrap().len() <= KEPT + 3);

        let edit = normalize_tool_detail(json!({
            "type": "edit",
            "filePath": "/w/a.rs",
            "oldString": "ctx1\nold\nctx2\n",
            "newString": "ctx1\nnew1\nnew2\nctx2\n",
        }));
        assert_eq!(edit["addedLines"], 2);
        assert_eq!(edit["removedLines"], 1);
        assert!(edit.get("oldString").is_none());
        assert!(edit.get("newString").is_none());
        assert!(
            edit["unifiedDiff"]
                .as_str()
                .unwrap()
                .contains("-old\n+new1\n+new2\n")
        );
    }

    #[test]
    fn myers_and_unified_diff_roundtrip_across_varied_inputs() {
        let alphabet = ["a", "b", "c", "+++x", "---y", ""];
        let mut seed = 0x1234_5678_9abc_def0u64;
        let mut next = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            (seed >> 33) as usize
        };
        for _ in 0..300 {
            let n = next() % 20;
            let m = next() % 20;
            let a_lines: Vec<&str> = (0..n).map(|_| alphabet[next() % alphabet.len()]).collect();
            let b_lines: Vec<&str> = (0..m).map(|_| alphabet[next() % alphabet.len()]).collect();
            let ops = myers(&a_lines, &b_lines);
            let mut reconstructed_a = Vec::new();
            let mut reconstructed_b = Vec::new();
            for op in ops {
                match op {
                    Op::Equal(i, j) => {
                        assert_eq!(a_lines[i], b_lines[j]);
                        reconstructed_a.push(a_lines[i]);
                        reconstructed_b.push(b_lines[j]);
                    }
                    Op::Delete(i) => reconstructed_a.push(a_lines[i]),
                    Op::Insert(j) => reconstructed_b.push(b_lines[j]),
                }
            }
            assert_eq!(reconstructed_a, a_lines);
            assert_eq!(reconstructed_b, b_lines);

            let old = if a_lines.is_empty() {
                String::new()
            } else {
                format!("{}\n", a_lines.join("\n"))
            };
            let new = if b_lines.is_empty() {
                String::new()
            } else {
                format!("{}\n", b_lines.join("\n"))
            };
            let (diff, added, removed) = unified_diff(&old, &new);
            assert_eq!(count_unified_diff(&diff), (added, removed), "diff:\n{diff}");
        }
    }

    #[test]
    fn edit_from_blocks_and_file_blocks_aggregate_chunks_and_counts() {
        let single = edit_from_blocks(
            json!("/w/a.rs"),
            [
                ("k1\nv1\n", "k1\nv2\n"),
                ("same\n", "same\n"),
                ("k2\nv3\n", "k2\nv4\nv5\n"),
            ],
        );
        assert_eq!(single["type"], "edit");
        assert_eq!(single["filePath"], "/w/a.rs");
        assert_eq!(single["addedLines"], 3);
        assert_eq!(single["removedLines"], 2);
        let single_diff = single["unifiedDiff"].as_str().unwrap();
        assert_eq!(
            single_diff,
            "@@ -1,2 +1,2 @@\n k1\n-v1\n+v2\n@@ -1,2 +1,3 @@\n k2\n-v3\n+v4\n+v5\n"
        );

        let multi = edit_from_file_blocks(
            json!("/w/one.rs"),
            [
                (Some("/w/one.rs"), "a\nb\n", "a\nc\n"),
                (Some("/w/same.rs"), "x\n", "x\n"),
                (Some("/w/two.rs"), "", "x\ny\n"),
            ],
        );
        assert_eq!(multi["type"], "edit");
        assert_eq!(multi["filePath"], "/w/one.rs");
        assert_eq!(multi["addedLines"], 3);
        assert_eq!(multi["removedLines"], 1);
        let multi_diff = multi["unifiedDiff"].as_str().unwrap();
        assert!(multi_diff.contains("--- a//w/one.rs\n+++ b//w/one.rs\n"));
        assert!(!multi_diff.contains("/w/same.rs"));
        assert!(multi_diff.contains("--- a//w/two.rs\n+++ b//w/two.rs\n"));
    }

    #[test]
    fn write_from_add_distinguishes_raw_content_from_unified_diff() {
        let raw = write_from_add(json!("/w/new.txt"), "hello\nworld\n");
        assert_eq!(
            raw,
            json!({
                "type": "write",
                "filePath": "/w/new.txt",
                "content": "hello\nworld\n",
                "addedLines": 2,
                "removedLines": 0,
            })
        );

        let diff_text = "--- /dev/null\n+++ b/w/new.txt\n@@ -0,0 +1,2 @@\n+hello\n+world\n";
        let from_diff = write_from_add(json!("/w/new.txt"), diff_text);
        assert_eq!(
            from_diff,
            json!({
                "type": "write",
                "filePath": "/w/new.txt",
                "unifiedDiff": diff_text,
                "addedLines": 2,
                "removedLines": 0,
            })
        );
    }

    struct Lcg(u32);

    impl Lcg {
        fn new(seed: u32) -> Self {
            Self(seed)
        }

        fn next(&mut self) -> usize {
            self.0 = self.0.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            self.0 as usize
        }

        fn range(&mut self, max_inclusive: usize) -> usize {
            self.next() % (max_inclusive + 1)
        }
    }

    fn apply_unified_hunks(old_lines: &[&str], diff: &str) -> Vec<String> {
        if diff.is_empty() {
            return old_lines.iter().map(|s| (*s).to_owned()).collect();
        }
        let diff_lines = split_lines(diff);
        let mut out = Vec::new();
        let mut old_idx = 0usize;
        let mut i = 0usize;
        while i < diff_lines.len() {
            let line = diff_lines[i];
            if !line.starts_with("@@ -") {
                i += 1;
                continue;
            }
            let rest = line.strip_prefix("@@ -").unwrap();
            let old_part = rest.split_whitespace().next().unwrap();
            let mut parts = old_part.split(',');
            let old_start: usize = parts.next().unwrap().parse().unwrap();
            let old_count: usize = parts.next().map(|s| s.parse().unwrap()).unwrap_or(1);
            let target_old = if old_count == 0 {
                old_start
            } else {
                old_start - 1
            };
            while old_idx < target_old {
                out.push(old_lines[old_idx].to_owned());
                old_idx += 1;
            }
            i += 1;
            while i < diff_lines.len() && !diff_lines[i].starts_with("@@") {
                let dl = diff_lines[i];
                if let Some(body) = dl.strip_prefix(' ') {
                    assert_eq!(old_lines[old_idx], body);
                    out.push(body.to_owned());
                    old_idx += 1;
                } else if let Some(body) = dl.strip_prefix('-') {
                    assert_eq!(old_lines[old_idx], body);
                    old_idx += 1;
                } else if let Some(body) = dl.strip_prefix('+') {
                    out.push(body.to_owned());
                }
                i += 1;
            }
        }
        while old_idx < old_lines.len() {
            out.push(old_lines[old_idx].to_owned());
            old_idx += 1;
        }
        out
    }

    #[test]
    fn split_lines_and_line_count_satisfy_posix_and_crlf_invariance() {
        let alphabet = [
            "a",
            "b",
            "c",
            "",
            "+plus",
            "-minus",
            "+++ b/x",
            "--- a/x",
            "@@ -1,1 +1,1 @@",
            "  ctx",
            "中文行",
        ];
        let mut rng = Lcg::new(1005);
        assert_eq!(line_count(""), 0);
        assert!(split_lines("").is_empty());
        for _ in 0..250 {
            let n = rng.range(12);
            let lines: Vec<&str> = (0..n)
                .map(|_| alphabet[rng.next() % alphabet.len()])
                .collect();
            let lf = lines.join("\n");
            let crlf = lines.join("\r\n");
            assert_eq!(line_count(&lf), line_count(&crlf));
            assert_eq!(split_lines(&lf), split_lines(&crlf));
            if !lf.is_empty() && !lf.ends_with('\n') {
                assert_eq!(line_count(&format!("{lf}\n")), line_count(&lf));
                assert_eq!(line_count(&format!("{crlf}\r\n")), line_count(&crlf));
            }
        }
    }

    #[test]
    fn unified_diff_reconstructs_new_text_and_preserves_conservation_law() {
        let alphabet = [
            "a",
            "b",
            "c",
            "",
            "+plus",
            "-minus",
            "+++ b/x",
            "--- a/x",
            "@@ -1,1 +1,1 @@",
            "  ctx",
            "中文行",
        ];
        let mut rng = Lcg::new(1006);
        for _ in 0..250 {
            let old_len = rng.range(20);
            let new_len = rng.range(20);
            let old_arr: Vec<&str> = (0..old_len)
                .map(|_| alphabet[rng.next() % alphabet.len()])
                .collect();
            let new_arr: Vec<&str> = (0..new_len)
                .map(|_| alphabet[rng.next() % alphabet.len()])
                .collect();
            let old_text = if old_arr.is_empty() {
                String::new()
            } else {
                format!("{}\n", old_arr.join("\n"))
            };
            let new_text = if new_arr.is_empty() {
                String::new()
            } else {
                format!("{}\n", new_arr.join("\n"))
            };

            let (diff, added, removed) = unified_diff(&old_text, &new_text);
            if old_text == new_text {
                assert!(diff.is_empty());
                assert_eq!((added, removed), (0, 0));
            } else {
                assert_eq!(
                    apply_unified_hunks(&split_lines(&old_text), &diff),
                    split_lines(&new_text)
                );
                assert_eq!(
                    added as i64 - removed as i64,
                    line_count(&new_text) as i64 - line_count(&old_text) as i64
                );
                let with_headers = format!("diff --git a/f b/f\n--- a/f\n+++ b/f\n{diff}");
                assert_eq!(count_unified_diff(&with_headers), (added, removed));
            }
        }
    }

    #[test]
    fn myers_matches_exact_lcs_optimality_and_diff_git_resets_hunk_counting() {
        let mut all_strings: Vec<Vec<&str>> = vec![Vec::new()];
        for len in 1..=4usize {
            for mask in 0..(1usize << len) {
                let mut arr = Vec::with_capacity(len);
                for bit in 0..len {
                    arr.push(if (mask & (1 << bit)) != 0 { "B" } else { "A" });
                }
                all_strings.push(arr);
            }
        }
        let lcs_len = |a: &[&str], b: &[&str]| -> usize {
            let mut dp = vec![vec![0usize; b.len() + 1]; a.len() + 1];
            for i in 1..=a.len() {
                for j in 1..=b.len() {
                    dp[i][j] = if a[i - 1] == b[j - 1] {
                        dp[i - 1][j - 1] + 1
                    } else {
                        dp[i - 1][j].max(dp[i][j - 1])
                    };
                }
            }
            dp[a.len()][b.len()]
        };
        for a in &all_strings {
            for b in &all_strings {
                let old_text = if a.is_empty() {
                    String::new()
                } else {
                    format!("{}\n", a.join("\n"))
                };
                let new_text = if b.is_empty() {
                    String::new()
                } else {
                    format!("{}\n", b.join("\n"))
                };
                let (_, added, removed) = unified_diff(&old_text, &new_text);
                let optimal = (a.len() + b.len() - 2 * lcs_len(a, b)) as u64;
                assert_eq!(added + removed, optimal);
            }
        }

        let truncated_multi = "\
diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,5 +1,5 @@
-old
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,1 +1,1 @@
+new
";
        assert_eq!(count_unified_diff(truncated_multi), (1, 1));
    }

    #[test]
    fn unified_diff_handles_edge_cases_context_crlf_and_budget_fallback() {
        assert_eq!(unified_diff("", ""), (String::new(), 0, 0));
        assert_eq!(unified_diff("a\nb", "a\nb\n"), (String::new(), 0, 0));

        let (crlf_diff, added, removed) = unified_diff("a\r\nb\r\n", "a\r\nc\r\n");
        assert_eq!((added, removed), (1, 1));
        assert!(!crlf_diff.contains('\r'));
        assert_eq!(crlf_diff, "@@ -1,2 +1,2 @@\n a\n-b\n+c\n");

        let old_lines: Vec<String> = (0..120).map(|i| format!("row-{i}")).collect();
        let mut new_lines = old_lines.clone();
        new_lines[10] = "row-10-changed".into();
        new_lines.drain(50..52);
        new_lines.splice(
            88..88,
            ["added-a".into(), "added-b".into(), "added-c".into()],
        );
        let old_text = format!("{}\n", old_lines.join("\n"));
        let new_text = format!("{}\n", new_lines.join("\n"));
        let (multi_diff, added, removed) = unified_diff(&old_text, &new_text);
        assert_eq!((added, removed), (4, 3));
        assert_eq!(count_unified_diff(&multi_diff), (4, 3));
        assert_eq!(
            multi_diff.lines().filter(|l| l.starts_with("@@ ")).count(),
            3
        );
        assert_eq!(
            apply_unified_hunks(&split_lines(&old_text), &multi_diff),
            split_lines(&new_text)
        );

        let a_huge = format!(
            "{}\n",
            (0..1200)
                .map(|i| format!("old-{i}"))
                .collect::<Vec<_>>()
                .join("\n")
        );
        let b_huge = format!(
            "{}\n",
            (0..1200)
                .map(|i| format!("new-{i}"))
                .collect::<Vec<_>>()
                .join("\n")
        );
        let (fallback_diff, f_add, f_rem) = unified_diff(&a_huge, &b_huge);
        assert_eq!((f_add, f_rem), (1200, 1200));
        assert_eq!(count_unified_diff(&fallback_diff), (1200, 1200));
        assert_eq!(
            apply_unified_hunks(&split_lines(&a_huge), &fallback_diff),
            split_lines(&b_huge)
        );

        let overwrite_write = normalize_tool_detail(json!({
            "type": "write",
            "filePath": "/w/a.ts",
            "content": "l1\nl2\nl3\n",
            "unifiedDiff": "@@ -1,3 +1,3 @@\n l1\n-old\n+l2\n l3\n",
        }));
        assert_eq!(overwrite_write["addedLines"], 1);
        assert_eq!(overwrite_write["removedLines"], 1);

        let clipped_precomputed = normalize_tool_detail(json!({
            "type": "edit",
            "filePath": "/w/big.ts",
            "unifiedDiff": "@@ -1,1 +1,1 @@\n-a\n+b…",
            "addedLines": 420,
            "removedLines": 180,
        }));
        assert_eq!(clipped_precomputed["addedLines"], 420);
        assert_eq!(clipped_precomputed["removedLines"], 180);

        let noop_edit = normalize_tool_detail(json!({
            "type": "edit",
            "filePath": "/w/a.ts",
            "oldString": "same\n",
            "newString": "same\n",
        }));
        assert_eq!(noop_edit["unifiedDiff"], "");
        assert_eq!(noop_edit["addedLines"], 0);
        assert_eq!(noop_edit["removedLines"], 0);
        assert!(noop_edit.get("oldString").is_none());
        assert!(noop_edit.get("newString").is_none());

        let already_clipped = format!("{}…", "a".repeat(KEPT));
        assert_eq!(already_clipped.len(), KEPT + '…'.len_utf8());
        assert!(!needs_clip(&already_clipped));
        assert_eq!(clip(&already_clipped), already_clipped);
        let canonical = json!({
            "type": "edit",
            "filePath": "/w/big.ts",
            "unifiedDiff": already_clipped,
            "addedLines": 1000,
            "removedLines": 500,
        });
        assert_eq!(normalize_tool_detail(canonical.clone()), canonical);
    }
}
