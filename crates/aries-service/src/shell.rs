use serde_json::Value;
use std::{borrow::Cow, path::Path};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellStatement {
    pub pipeline: Vec<ShellSegment>,
    pub heredoc_safe: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellSegment {
    pub env_vars: Vec<String>,
    pub argv: Vec<String>,
    pub redirects: Vec<(String, String)>,
    pub has_unsafe_expansion: bool,
    pub has_var_expansion: bool,
}

pub fn extract_command(value: Option<&Value>) -> Option<Cow<'_, str>> {
    match value? {
        Value::String(s) => {
            let trimmed = s.trim();
            (!trimmed.is_empty()).then_some(Cow::Borrowed(trimmed))
        }
        Value::Array(parts) => {
            let items: Vec<&str> = parts.iter().filter_map(Value::as_str).collect();
            if items.is_empty() {
                return None;
            }
            if let Some(inner) = unwrap_shell_argv(&items) {
                return Some(Cow::Borrowed(inner.trim()));
            }
            let joined = items
                .iter()
                .map(|part| shell_quote_if_needed(part))
                .collect::<Vec<_>>()
                .join(" ");
            let trimmed = joined.trim();
            (!trimmed.is_empty()).then_some(Cow::Owned(trimmed.to_owned()))
        }
        _ => None,
    }
}

pub fn shell_quote_if_needed(arg: &str) -> String {
    if arg.is_empty() {
        return "''".to_owned();
    }
    if arg.chars().all(|c| {
        c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-' | ':' | '=' | '@' | '+')
    }) {
        arg.to_owned()
    } else {
        format!("'{}'", arg.replace('\'', "'\\''"))
    }
}

pub fn unwrap_shell_argv<'a>(argv: &[&'a str]) -> Option<&'a str> {
    let mut slice = argv;
    if slice.first().is_some_and(|b| binary_basename(b) == "env") {
        slice = &slice[1..];
        while slice.first().is_some_and(|a| a.contains('=')) {
            slice = &slice[1..];
        }
    }
    let shell = binary_basename(slice.first()?);
    if !matches!(shell, "sh" | "bash" | "zsh" | "dash" | "fish") {
        return None;
    }
    match slice {
        [_, flag, cmd]
            if matches!(
                *flag,
                "-c" | "-lc" | "-cl" | "-ic" | "-ci" | "-lic" | "-ilc"
            ) =>
        {
            Some(*cmd)
        }
        [_, f1, f2, cmd] if matches!((*f1, *f2), ("-l", "-c") | ("-c", "-l")) => Some(*cmd),
        _ => None,
    }
}

pub fn binary_basename(token: &str) -> &str {
    Path::new(token)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(token)
}

pub fn binary_name(argv: &[String]) -> Option<&str> {
    argv.first().map(|s| binary_basename(s))
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Tok {
    Word {
        text: String,
        unsafe_exp: bool,
        var_exp: bool,
    },
    Pipe,
    And,
    Or,
    Semi,
    Newline,
    Redir(String),
    Heredoc {
        delim: String,
        quoted: bool,
    },
    Subshell,
}

fn tokenize_shell(input: &str) -> Option<Vec<Tok>> {
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    let mut out = Vec::new();
    let mut pending_heredocs: Vec<(String, bool, bool)> = Vec::new();

    let consume_heredocs =
        |pending: &mut Vec<(String, bool, bool)>, chars: &[char], idx: &mut usize| -> bool {
            for (delim, quoted, strip_tabs) in std::mem::take(pending) {
                let mut closed = false;
                let mut body_unsafe = false;
                while *idx < chars.len() {
                    let start = *idx;
                    while *idx < chars.len() && chars[*idx] != '\n' {
                        *idx += 1;
                    }
                    let mut end = *idx;
                    if *idx < chars.len() && chars[*idx] == '\n' {
                        *idx += 1;
                    }
                    if end > start && chars[end - 1] == '\r' {
                        end -= 1;
                    }
                    let hline: String = chars[start..end].iter().collect();
                    let candidate = if strip_tabs {
                        hline.trim_start_matches('\t')
                    } else {
                        hline.as_str()
                    };
                    if candidate == delim {
                        closed = true;
                        break;
                    }
                    if !quoted
                        && (hline.contains("$(")
                            || hline.contains('`')
                            || hline.contains("${")
                            || hline.contains('\\'))
                    {
                        body_unsafe = true;
                    }
                }
                if !closed || body_unsafe {
                    return false;
                }
            }
            true
        };

    while i < chars.len() {
        let c = chars[i];
        if c != '\n' && c.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if c == '\n' {
            i += 1;
            if !pending_heredocs.is_empty()
                && !consume_heredocs(&mut pending_heredocs, &chars, &mut i)
            {
                return None;
            }
            if i < chars.len() {
                out.push(Tok::Newline);
            }
            continue;
        }
        if c == '\\' && i + 1 < chars.len() && chars[i + 1] == '\n' {
            i += 2;
            continue;
        }
        if c == '\\' && i + 2 < chars.len() && chars[i + 1] == '\r' && chars[i + 2] == '\n' {
            i += 3;
            continue;
        }
        if c == '#' && (i == 0 || matches!(chars[i - 1], ' ' | '\t' | '\n' | '\r')) {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        match c {
            '(' | ')' => {
                out.push(Tok::Subshell);
                i += 1;
            }
            ';' => {
                out.push(Tok::Semi);
                i += 1;
            }
            '|' => {
                if i + 1 < chars.len() && chars[i + 1] == '|' {
                    out.push(Tok::Or);
                    i += 2;
                } else {
                    out.push(Tok::Pipe);
                    i += 1;
                }
            }
            '&' => {
                if i + 1 < chars.len() && chars[i + 1] == '&' {
                    out.push(Tok::And);
                    i += 2;
                } else if i + 1 < chars.len() && chars[i + 1] == '>' {
                    let mut op = String::from("&>");
                    i += 2;
                    if i < chars.len() && chars[i] == '>' {
                        op.push('>');
                        i += 1;
                    }
                    out.push(Tok::Redir(op));
                } else {
                    return None;
                }
            }
            '>' => {
                let mut op = String::from(">");
                i += 1;
                if i < chars.len() && (chars[i] == '>' || chars[i] == '&') {
                    op.push(chars[i]);
                    i += 1;
                }
                out.push(Tok::Redir(op));
            }
            '<' => {
                if i + 1 < chars.len() && chars[i + 1] == '<' {
                    i += 2;
                    let mut strip_tabs = false;
                    if i < chars.len() && chars[i] == '-' {
                        strip_tabs = true;
                        i += 1;
                    }
                    while i < chars.len() && matches!(chars[i], ' ' | '\t') {
                        i += 1;
                    }
                    let mut quoted = false;
                    let mut delim = String::new();
                    if i < chars.len() && (chars[i] == '\'' || chars[i] == '"') {
                        let q = chars[i];
                        quoted = true;
                        i += 1;
                        while i < chars.len() && chars[i] != q && chars[i] != '\n' {
                            delim.push(chars[i]);
                            i += 1;
                        }
                        if i >= chars.len() || chars[i] != q {
                            return None;
                        }
                        i += 1;
                    } else {
                        while i < chars.len()
                            && !chars[i].is_ascii_whitespace()
                            && !matches!(chars[i], ';' | '|' | '&' | '>' | '<')
                        {
                            delim.push(chars[i]);
                            i += 1;
                        }
                    }
                    if delim.is_empty()
                        || !delim
                            .chars()
                            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
                    {
                        return None;
                    }
                    pending_heredocs.push((delim.clone(), quoted, strip_tabs));
                    out.push(Tok::Heredoc { delim, quoted });
                } else {
                    out.push(Tok::Redir("<".to_owned()));
                    i += 1;
                }
            }
            _ => {
                if c.is_ascii_digit() && i + 1 < chars.len() && chars[i + 1] == '>' {
                    let mut op = String::new();
                    op.push(c);
                    op.push('>');
                    i += 2;
                    if i < chars.len() && (chars[i] == '>' || chars[i] == '&') {
                        op.push(chars[i]);
                        i += 1;
                    }
                    out.push(Tok::Redir(op));
                    continue;
                }
                let word_start = i;
                let mut word = String::new();
                let mut unsafe_exp = false;
                let mut var_exp = false;
                while i < chars.len() {
                    let ch = chars[i];
                    if ch.is_ascii_whitespace()
                        || matches!(ch, ';' | '|' | '&' | '>' | '<' | '(' | ')')
                    {
                        break;
                    }
                    match ch {
                        '\'' => {
                            i += 1;
                            while i < chars.len() && chars[i] != '\'' {
                                word.push(chars[i]);
                                i += 1;
                            }
                            if i >= chars.len() {
                                return None;
                            }
                            i += 1;
                        }
                        '"' => {
                            i += 1;
                            while i < chars.len() && chars[i] != '"' {
                                if chars[i] == '\\' && i + 1 < chars.len() {
                                    let next = chars[i + 1];
                                    if next == '\n' {
                                        i += 2;
                                        continue;
                                    }
                                    if matches!(next, '"' | '\\' | '$' | '`') {
                                        word.push(next);
                                        i += 2;
                                        continue;
                                    }
                                }
                                if chars[i] == '`'
                                    || (chars[i] == '$'
                                        && i + 1 < chars.len()
                                        && chars[i + 1] == '(')
                                {
                                    unsafe_exp = true;
                                } else if chars[i] == '$'
                                    && i + 1 < chars.len()
                                    && (chars[i + 1] == '{'
                                        || chars[i + 1].is_ascii_alphabetic()
                                        || chars[i + 1] == '_'
                                        || chars[i + 1].is_ascii_digit()
                                        || matches!(chars[i + 1], '@' | '*' | '?' | '#' | '$'))
                                {
                                    var_exp = true;
                                }
                                word.push(chars[i]);
                                i += 1;
                            }
                            if i >= chars.len() {
                                return None;
                            }
                            i += 1;
                        }
                        '\\' => {
                            if i + 1 < chars.len() {
                                if chars[i + 1] == '\n' {
                                    i += 2;
                                    continue;
                                }
                                word.push(chars[i + 1]);
                                i += 2;
                            } else {
                                i += 1;
                            }
                        }
                        '`' => {
                            unsafe_exp = true;
                            word.push(ch);
                            i += 1;
                        }
                        '$' if i + 1 < chars.len() && chars[i + 1] == '(' => {
                            unsafe_exp = true;
                            word.push(ch);
                            i += 1;
                        }
                        '$' if i + 1 < chars.len()
                            && (chars[i + 1] == '{'
                                || chars[i + 1].is_ascii_alphabetic()
                                || chars[i + 1] == '_'
                                || chars[i + 1].is_ascii_digit()
                                || matches!(chars[i + 1], '@' | '*' | '?' | '#' | '$')) =>
                        {
                            var_exp = true;
                            word.push(ch);
                            i += 1;
                        }
                        _ => {
                            word.push(ch);
                            i += 1;
                        }
                    }
                }
                if i == word_start {
                    return None;
                }
                out.push(Tok::Word {
                    text: word,
                    unsafe_exp,
                    var_exp,
                });
            }
        }
    }

    if !pending_heredocs.is_empty() {
        return None;
    }

    Some(out)
}

pub fn parse_shell_statements(raw: &str) -> Option<Vec<ShellStatement>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let stmts = parse_shell_statements_once(trimmed)?;
    if stmts.len() == 1
        && stmts[0].pipeline.len() == 1
        && stmts[0].pipeline[0].redirects.is_empty()
        && !stmts[0].pipeline[0].has_unsafe_expansion
    {
        let argv_refs: Vec<&str> = stmts[0].pipeline[0]
            .argv
            .iter()
            .map(String::as_str)
            .collect();
        if let Some(inner) = unwrap_shell_argv(&argv_refs) {
            return parse_shell_statements_once(inner.trim());
        }
    }
    Some(stmts)
}

fn parse_shell_statements_once(raw: &str) -> Option<Vec<ShellStatement>> {
    let tokens = tokenize_shell(raw)?;
    let mut statements = Vec::new();
    let mut cur_pipeline: Vec<ShellSegment> = Vec::new();
    let mut cur_seg = ShellSegment {
        env_vars: Vec::new(),
        argv: Vec::new(),
        redirects: Vec::new(),
        has_unsafe_expansion: false,
        has_var_expansion: false,
    };
    let mut heredoc_safe = false;
    let mut i = 0;

    let finish_seg = |seg: &mut ShellSegment, pipe: &mut Vec<ShellSegment>| {
        if !seg.argv.is_empty() || !seg.redirects.is_empty() || !seg.env_vars.is_empty() {
            pipe.push(std::mem::replace(
                seg,
                ShellSegment {
                    env_vars: Vec::new(),
                    argv: Vec::new(),
                    redirects: Vec::new(),
                    has_unsafe_expansion: false,
                    has_var_expansion: false,
                },
            ));
        }
    };
    let finish_stmt = |seg: &mut ShellSegment,
                       pipe: &mut Vec<ShellSegment>,
                       heredoc: &mut bool,
                       out: &mut Vec<ShellStatement>| {
        finish_seg(seg, pipe);
        if !pipe.is_empty() {
            out.push(ShellStatement {
                pipeline: std::mem::take(pipe),
                heredoc_safe: std::mem::take(heredoc),
            });
        }
    };

    while i < tokens.len() {
        match &tokens[i] {
            Tok::Subshell => return None,
            Tok::Semi | Tok::And | Tok::Or | Tok::Newline => {
                finish_stmt(
                    &mut cur_seg,
                    &mut cur_pipeline,
                    &mut heredoc_safe,
                    &mut statements,
                );
            }
            Tok::Pipe => {
                if cur_seg.argv.is_empty() {
                    return None;
                }
                finish_seg(&mut cur_seg, &mut cur_pipeline);
            }
            Tok::Heredoc { .. } => {
                heredoc_safe = true;
            }
            Tok::Redir(op) => {
                let Some(Tok::Word {
                    text,
                    unsafe_exp,
                    var_exp,
                }) = tokens.get(i + 1)
                else {
                    return None;
                };
                if *unsafe_exp {
                    cur_seg.has_unsafe_expansion = true;
                }
                if *var_exp {
                    cur_seg.has_var_expansion = true;
                }
                cur_seg.redirects.push((op.clone(), text.clone()));
                i += 1;
            }
            Tok::Word {
                text,
                unsafe_exp,
                var_exp,
            } => {
                if *unsafe_exp {
                    cur_seg.has_unsafe_expansion = true;
                }
                if *var_exp {
                    cur_seg.has_var_expansion = true;
                }
                if cur_seg.argv.is_empty() && is_env_assignment(text) {
                    cur_seg.env_vars.push(text.clone());
                } else {
                    cur_seg.argv.push(text.clone());
                }
            }
        }
        i += 1;
    }
    finish_stmt(
        &mut cur_seg,
        &mut cur_pipeline,
        &mut heredoc_safe,
        &mut statements,
    );
    (!statements.is_empty()).then_some(statements)
}

pub fn is_env_assignment(token: &str) -> bool {
    let Some((name, _)) = token.split_once('=') else {
        return false;
    };
    !name.is_empty()
        && name
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

pub fn is_benign_devnull_redirect(op: &str, target: &str) -> bool {
    matches!(
        (op, target),
        (">" | "1>" | "2>" | "&>", "/dev/null") | (">&" | "2>&" | "1>&", "1" | "2")
    )
}

#[cfg(test)]
mod tests;
