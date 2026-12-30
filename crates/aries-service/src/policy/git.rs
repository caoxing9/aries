fn is_safe_git_config_override(kv: &str) -> bool {
    let key = kv
        .split_once('=')
        .map_or(kv, |(k, _)| k)
        .to_ascii_lowercase();
    key.starts_with("color.") || key.starts_with("advice.") || key == "core.quotepath"
}

pub(super) fn is_safe_readonly_git(args: &[&str]) -> bool {
    let Some((sub, rest)) = parse_git_subcommand(args) else {
        return false;
    };
    if rest.iter().any(|a| {
        *a == "--output"
            || a.starts_with("--output=")
            || *a == "--ext-diff"
            || *a == "--open-files-in-pager"
            || a.starts_with("--open-files-in-pager=")
    }) {
        return false;
    }
    match sub {
        "status" | "diff" | "log" | "show" | "rev-parse" | "ls-files" | "blame" | "shortlog"
        | "describe" | "merge-base" | "rev-list" | "name-rev" | "for-each-ref" | "cat-file"
        | "ls-tree" => true,
        "grep" => !rest.iter().any(|a| {
            *a == "-O"
                || a.starts_with("-O")
                || (a.starts_with('-') && !a.starts_with("--") && a[1..].contains('O'))
        }),
        "branch" => {
            let mut has_list_mode = false;
            let mut has_positional = false;
            for &f in rest {
                if matches!(
                    f,
                    "-d" | "-D"
                        | "-m"
                        | "-M"
                        | "-c"
                        | "-C"
                        | "-f"
                        | "--delete"
                        | "--move"
                        | "--copy"
                        | "--force"
                        | "--set-upstream-to"
                        | "--unset-upstream"
                        | "--edit-description"
                ) || f.starts_with("--set-upstream-to=")
                    || (f.starts_with('-')
                        && !f.starts_with("--")
                        && f[1..].contains(['d', 'D', 'm', 'M', 'c', 'C', 'f', 'u']))
                {
                    return false;
                }
                if matches!(
                    f,
                    "-l" | "--list"
                        | "--show-current"
                        | "--contains"
                        | "--no-contains"
                        | "--merged"
                        | "--no-merged"
                        | "--points-at"
                ) {
                    has_list_mode = true;
                } else if !f.starts_with('-') {
                    has_positional = true;
                }
            }
            !has_positional || has_list_mode
        }
        "tag" => {
            let mut has_list = rest.is_empty();
            for &f in rest {
                if matches!(
                    f,
                    "-d" | "--delete"
                        | "-f"
                        | "--force"
                        | "-a"
                        | "--annotate"
                        | "-s"
                        | "--sign"
                        | "-u"
                        | "-m"
                        | "-F"
                        | "-v"
                        | "--verify"
                ) || (f.starts_with('-')
                    && !f.starts_with("--")
                    && f[1..].contains(['d', 'f', 'a', 's', 'u', 'm', 'F']))
                {
                    return false;
                }
                if matches!(f, "-l" | "--list") {
                    has_list = true;
                }
            }
            has_list
        }
        _ => false,
    }
}

fn parse_git_subcommand<'a>(args: &'a [&'a str]) -> Option<(&'a str, &'a [&'a str])> {
    let mut i = 0;
    while i < args.len() {
        let a = args[i];
        if a == "-C" {
            args.get(i + 1)?;
            i += 2;
            continue;
        }
        if a.starts_with("-C") && a.len() > 2 {
            i += 1;
            continue;
        }
        if a == "-c" {
            let kv = *args.get(i + 1)?;
            if !is_safe_git_config_override(kv) {
                return None;
            }
            i += 2;
            continue;
        }
        if let Some(kv) = a.strip_prefix("-c").filter(|s| !s.is_empty()) {
            if !is_safe_git_config_override(kv) {
                return None;
            }
            i += 1;
            continue;
        }
        if matches!(a, "--git-dir" | "--work-tree") {
            args.get(i + 1)?;
            i += 2;
            continue;
        }
        if matches!(
            a,
            "--no-pager" | "--paginate" | "--literal-pathspecs" | "--no-optional-locks"
        ) || a.starts_with("--git-dir=")
            || a.starts_with("--work-tree=")
        {
            i += 1;
            continue;
        }
        if a.starts_with('-') {
            return None;
        }
        return Some((a, &args[i + 1..]));
    }
    None
}
