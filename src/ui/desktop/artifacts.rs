//! The explorer's "Artifacts" page (as T3 Code's artifact wall): what the
//! open conversation made, or every conversation of its project. A card
//! shows the one picked (the newest picture to begin with) with what can be
//! done with it; under it the files by day, each its kind, name, folder
//! and time.

use crate::daemon::connection::Artifact;
use crate::i18n::{t, tf};
use crate::store;
use crate::ui::kit::text;
use crate::ui::kit::*;
use nsh_core::{element::FontWeight, prelude::*};

/// The kinds a list can be narrowed to, in order, with their words.
const KINDS: [(&str, &str); 4] = [("image", "Images"), ("page", "Pages"), ("video", "Videos"), ("document", "Documents")];

pub(crate) fn artifacts_view(shown: Memo<bool>) -> View {
    // Asked again when the page shows, the conversation changes, or its
    // turn ends (what it made is there then).
    let agent = computed(|| store::selected_agent().map(|a| (a.id.clone(), a.is_running())));
    effect(move || {
        if shown.get() {
            agent.with(|_| ());
            untracked(store::load_artifacts);
        }
    });
    let all = computed(store::artifacts);
    let kind = computed(store::artifacts_kind);
    let listed = computed(move || {
        let wanted = kind.get();
        all.get().unwrap_or_default().into_iter().filter(|a| wanted.as_deref().is_none_or(|k| a.kind == k)).collect::<Vec<_>>()
    });
    let picked = computed(move || {
        let list = listed.get();
        let chosen = store::picked_artifact();
        chosen
            .and_then(|path| list.iter().find(|a| a.path == path).cloned())
            .or_else(|| list.iter().find(|a| a.kind == "image").cloned())
    });
    // One slim row, as the Changes page's: the scope as two words (the
    // one shown in full colour), how many, and refresh. The kinds only
    // when there are two to choose between.
    view()
        .flex_1()
        .child(
            view()
                .flex_row()
                .items_center()
                .gap(sp(S3))
                .h(px(32.0))
                .pl(sp(S4))
                .pr(sp(S2))
                .child(scope_word(false, t("This conversation")))
                .child(scope_word(true, t("This project")))
                .child(view().flex_1())
                .child(
                    text(move || all.with(|a| a.as_ref().filter(|l| !l.is_empty()).map(|l| l.len().to_string()).unwrap_or_default()))
                        .text_size(tx(TEXT_SM))
                        .font_family(mono_font)
                        .text_color(FG_FAINT()),
                )
                .child(icon_btn(Icon::RotateCw, Sz::Sm, t("Refresh"), store::load_artifacts)),
        )
        .child(dynamic(move || {
            let list = all.get().unwrap_or_default();
            let now = kind.get();
            let kinds = KINDS.iter().filter(|(k, _)| list.iter().any(|a| a.kind == *k)).count();
            (kinds > 1).then(|| untracked(move || kind_chips(&list, now)).into_element())
        }))
        .child(view().flex_1().child(dynamic(move || {
            let Some(_) = all.get() else {
                return Some(untracked(|| view().py(sp(S8)).items_center().child(loading()).into_element()));
            };
            let list = listed.get();
            let card = picked.get();
            Some(untracked(move || {
                if list.is_empty() {
                    return super::explorer::empty_state(
                        Icon::Layers,
                        t("Nothing made yet"),
                        t("Files a conversation writes or names (pages, pictures, documents) show here once they are on the computer"),
                    )
                    .into_element();
                }
                let mut page = view().px(sp(S3)).pt(sp(S1)).pb(sp(S4)).gap(sp(S1));
                if let Some(card) = card {
                    page = page.child(preview_card(card, list.clone()));
                }
                let mut day = String::new();
                for artifact in list {
                    let this = day_of(artifact.modified);
                    if this != day {
                        page = page.child(text(this.clone()).text_size(tx(TEXT_XS)).text_color(FG_FAINT()).px(sp(S1)).pt(sp(S3)).pb(sp(S1)));
                        day = this;
                    }
                    page = page.child(artifact_row(artifact));
                }
                scroll().flex_1().child(page).into_element()
            }))
        })))
}

/// One of the scope's two words: pressed, the list is that scope's.
fn scope_word(project: bool, label: &'static str) -> impl IntoElement {
    let on = computed(move || store::artifacts_project() == project);
    nsh_base::button().hover(|s| s.bg(highlight())).rounded(px(R_LG))
        .on_press(move || store::set_artifacts_scope(project))
        .accessibility_label(label)
        .h(px(32.0))
        .justify_center()
        .child(
            text(label)
                .text_size(tx(TEXT_SM))
                .font_weight(FontWeight(500))
                .text_color(move || if on.get() { FG() } else { FG_FAINT() }),
        )
}

/// "All N", then each kind there is with its count; the one shown tinted.
fn kind_chips(list: &[Artifact], now: Option<String>) -> View {
    let mut row = view().flex_row().flex_wrap().gap(sp(S1)).px(sp(S3)).pb(sp(S2));
    // nsh-shadcn's Toggle: on for the kind shown.
    let chip = |label: String, on: bool, pick: Option<String>| {
        nsh_shadcn::toggle()
            .size(nsh_shadcn::ToggleSize::Sm)
            .pressed(Some(on))
            .label(Some(SharedString::from(label)))
            .on_pressed_change(move |_: &bool| store::set_artifacts_kind(pick.clone()))
    };
    row = row.child(chip(tf("All {}", &[&list.len().to_string()]), now.is_none(), None));
    for (kind, word) in KINDS {
        let count = list.iter().filter(|a| a.kind == kind).count();
        if count > 0 {
            row = row.child(chip(format!("{} {count}", t(word)), now.as_deref() == Some(kind), Some(kind.to_owned())));
        }
    }
    row
}

/// The one picked: a picture shown, else its kind; its name, size and
/// time; and what can be done with it. Its picture (or its expand
/// button) shows it large among `list`, the arrows stepping through them.
fn preview_card(artifact: Artifact, list: Vec<Artifact>) -> impl IntoElement {
    let here = store::on_this_mac();
    let (large, large_path) = (list.clone(), artifact.path.clone());
    let open_large = move || store::view_artifacts(large.clone(), &large_path);
    let media = if artifact.kind == "image" && here {
        view()
            .h(px(170.0))
            .bg(tint(FG(), 0.04))
            .overflow_hidden()
            .child(image(SharedString::from(format!("file://{}", artifact.path))).w_full().h_full().object_fit(nsh_core::ResizeMode::Cover))
    } else {
        view()
            .h(px(96.0))
            .bg(tint(FG(), 0.04))
            .items_center()
            .justify_center()
            .child(text(badge(&artifact)).text_size(tx(TEXT_LG)).font_weight(FontWeight(600)).text_color(FG_MUTED()).font_family(mono_font))
    };
    let meta = match (artifact.width, artifact.height) {
        (Some(w), Some(h)) => format!("{w} × {h} · {}", stamp(artifact.modified)),
        _ => format!("{} · {}", size(artifact.size), stamp(artifact.modified)),
    };
    let (attach, reveal, opened) = (artifact.path.clone(), artifact.path.clone(), artifact.path.clone());
    let wide = |label: &'static str, glyph: Icon, filled: bool, press: Box<dyn Fn()>| {
        nsh_base::button()
            .on_press(move || press())
            .accessibility_label(label)
            .flex_1()
            .h(px(32.0))
            .rounded(px(R_LG))
            .flex_row()
            .items_center()
            .justify_center()
            .gap(px(6.0))
            .bg(if filled { ACCENT().into() } else { tint(FG(), 0.06) })
            .hover(|s| s.opacity(0.85))
            .child(icon(glyph, 14.0).text_color(if filled { ACCENT_FG() } else { FG() }))
            .child(text(label).text_size(tx(TEXT_SM)).font_weight(FontWeight(500)).text_color(if filled { ACCENT_FG() } else { FG() }))
    };
    let mut actions = view().flex_row().gap(sp(S2));
    if here {
        actions = actions
            .child(wide(t("Attach to message"), Icon::Plus, true, Box::new(move || crate::ui::shared::composer::dropped(&[format!("file://{attach}")]))))
            .child(wide(t("Show in Finder"), Icon::FolderOpen, false, Box::new(move || store::reveal_path(&reveal))));
    }
    let page = artifact.kind == "page" && here;
    let press_media = open_large.clone();
    card()
        .mb(sp(S2))
        .child(nsh_base::button().hover(|s| s.opacity(0.72)).on_press(move || press_media()).accessibility_label(t("Preview large")).child(media))
        .child(
            view()
                .p(sp(S3))
                .gap(sp(S2))
                .child(
                    view()
                        .flex_row()
                        .items_center()
                        .gap(sp(S2))
                        .child(text(artifact.name.clone()).text_size(tx(TEXT_BASE)).font_weight(FontWeight(600)).number_of_lines(1).flex_1())
                        .when(page, |v| v.child(icon_btn(Icon::ExternalLink, Sz::Sm, t("Open"), move || store::open_artifact(&opened))))
                        .child(icon_btn(Icon::Maximize2, Sz::Sm, t("Preview large"), open_large)),
                )
                .child(text(meta).text_size(tx(TEXT_XS)).text_color(FG_MUTED()))
                .child(actions)
                .child(
                    view()
                        .flex_row()
                        .items_center()
                        .gap(px(5.0))
                        .child(icon(Icon::Info, 12.0).text_color(FG_FAINT()))
                        .child(text(t("A file being there does not mean it was checked")).text_size(tx(TEXT_XS)).text_color(FG_FAINT())),
                ),
        )
}

/// A file of the list: a thumbnail (a picture's) or its kind, its name and
/// folder, its time; pressed, it is the card's.
fn artifact_row(artifact: Artifact) -> impl IntoElement {
    let path = artifact.path.clone();
    let on = {
        let path = path.clone();
        computed(move || store::picked_artifact().as_deref() == Some(path.as_str()))
    };
    let lead = if artifact.kind == "image" && store::on_this_mac() {
        view()
            .w(px(40.0))
            .h(px(28.0))
            .rounded(px(R_SM))
            .overflow_hidden()
            .bg(tint(FG(), 0.05))
            .child(image(SharedString::from(format!("file://{}", artifact.path))).w_full().h_full().object_fit(nsh_core::ResizeMode::Cover))
    } else {
        view()
            .w(px(40.0))
            .h(px(28.0))
            .rounded(px(R_SM))
            .bg(tint(ACCENT(), 0.10))
            .items_center()
            .justify_center()
            .child(text(badge(&artifact)).text_size(px(9.0)).font_weight(FontWeight(700)).text_color(ACCENT()))
    };
    nsh_base::button()
        .on_press(move || store::pick_artifact(Some(path.clone())))
        .accessibility_label(artifact.name.clone())
        .flex_row()
        .items_center()
        .gap(sp(S2))
        .px(sp(S1))
        .py(px(5.0))
        .rounded(px(R_LG))
        .bg(move || if on.get() { highlight() } else { tint(FG(), 0.0) })
        .hover(|s| s.bg(highlight()))
        .child(lead)
        .child(
            view()
                .flex_1()
                .min_w(px(0.0))
                .gap(px(1.0))
                .child(text(artifact.name.clone()).text_size(tx(TEXT_SM)).text_color(FG()).number_of_lines(1))
                .when(!artifact.folder.is_empty(), |v| v.child(text(artifact.folder.clone()).text_size(tx(TEXT_XS)).text_color(FG_FAINT()).number_of_lines(1))),
        )
        .child(text(clock(artifact.modified)).text_size(tx(TEXT_XS)).font_family(mono_font).text_color(FG_FAINT()))
}

/// A file's kind in a few letters: its extension, as T3 Code's badge.
fn badge(artifact: &Artifact) -> String {
    artifact.extension.to_ascii_uppercase().chars().take(4).collect()
}

/// Local (seconds since the epoch, the day and the time of day) of Unix ms.
fn local(ms: i64) -> (i64, i64) {
    let utc = ms.div_euclid(1000);
    let local = utc + crate::usage::local_offset(utc);
    (local.div_euclid(86_400), local.rem_euclid(86_400))
}

/// "Today", "Yesterday" or the date, for the day a file changed.
fn day_of(ms: i64) -> String {
    let (day, _) = local(ms);
    let (today, _) = local(crate::usage::now() * 1000);
    match today - day {
        0 => t("Today").to_owned(),
        1 => t("Yesterday").to_owned(),
        _ => {
            let (year, month, date) = crate::usage::civil(day);
            format!("{year}-{month:02}-{date:02}")
        }
    }
}

fn clock(ms: i64) -> String {
    let (_, of_day) = local(ms);
    format!("{:02}:{:02}", of_day / 3600, of_day % 3600 / 60)
}

fn stamp(ms: i64) -> String {
    let (day, _) = local(ms);
    let (_, month, date) = crate::usage::civil(day);
    format!("{month}/{date} {}", clock(ms))
}

fn size(bytes: u64) -> String {
    if bytes >= 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / 1024.0 / 1024.0)
    } else {
        format!("{} KB", bytes.div_ceil(1024).max(1))
    }
}

/// The files a conversation made, large, over the whole window
/// (`Modal::Artifacts`): the one at `at` of `list`, its name and place
/// among them over it, arrows (and ← →) to the ones beside it, Escape or
/// the cross to close. A picture zooms and turns as a message's does.
pub(crate) fn viewer(list: Vec<Artifact>, at: usize) -> AnyElement {
    let Some(artifact) = list.get(at).cloned() else { return view().into_element() };
    let count = list.len();
    on_key("left", |_| store::step_artifact(-1));
    on_key("right", |_| store::step_artifact(1));
    let white = AdaptiveColor::rgb(0xffffff, 0xffffff);
    let dark = |o: f32| AdaptiveColor::rgb(0x000000, 0x000000).opacity(o);
    let round = move |glyph: Icon, label: &'static str, enabled: bool, size: f32, press: Box<dyn Fn()>| {
        nsh_base::button()
            .on_press(move || {
                if enabled {
                    press();
                }
            })
            .accessibility_label(label)
            .w(px(size))
            .h(px(size))
            .rounded(px(R_FULL))
            .items_center()
            .justify_center()
            .bg(dark(0.45))
            .opacity(if enabled { 1.0_f32 } else { 0.3 })
            .hover(move |s| s.bg(dark(0.7)))
            .child(icon(glyph, size * 0.45).text_color(white))
    };
    // A side's arrow, at the middle of its edge.
    let side = move |left: bool| {
        let (glyph, label, by) = if left { (Icon::ChevronLeft, t("Previous"), -1) } else { (Icon::ChevronRight, t("Next file"), 1) };
        let enabled = if left { at > 0 } else { at + 1 < count };
        let edge = view().absolute().top(px(0.0)).bottom(px(0.0)).justify_center().pointer_events(nsh_core::PointerEvents::BoxNone);
        let edge = if left { edge.left(sp(S4)) } else { edge.right(sp(S4)) };
        edge.child(round(glyph, label, enabled, 40.0, Box::new(move || store::step_artifact(by))))
    };
    let mut actions = view().flex_row().items_center().gap(sp(S2));
    if store::on_this_mac() {
        let (attach, reveal) = (artifact.path.clone(), artifact.path.clone());
        actions = actions
            .child(round(Icon::Plus, t("Attach to message"), true, 32.0, Box::new(move || {
                crate::ui::shared::composer::dropped(&[format!("file://{attach}")]);
                store::close_modal();
            })))
            .child(round(Icon::FolderOpen, t("Show in Finder"), true, 32.0, Box::new(move || store::reveal_path(&reveal))));
    }
    actions = actions.child(round(Icon::X, t("Close"), true, 32.0, Box::new(store::close_modal)));
    let bar = view()
        .absolute()
        .top(sp(S4))
        .left(sp(S4))
        .right(sp(S4))
        .flex_row()
        .items_center()
        .gap(sp(S3))
        .pointer_events(nsh_core::PointerEvents::BoxNone)
        .child(
            view()
                .flex_row()
                .items_center()
                .gap(sp(S2))
                .px(sp(S3))
                .h(px(32.0))
                .rounded(px(R_FULL))
                .bg(dark(0.45))
                .flex_shrink(1.0)
                .min_w(px(0.0))
                .child(text(artifact.name.clone()).text_size(tx(TEXT_SM)).font_weight(FontWeight(500)).text_color(white).number_of_lines(1).flex_shrink(1.0))
                .when(count > 1, |v| v.child(text(format!("{} / {count}", at + 1)).text_size(tx(TEXT_XS)).font_family(mono_font).text_color(white.opacity(0.7)))),
        )
        .child(view().flex_1())
        .child(actions);
    view()
        .flex_1()
        .child(shown(&artifact))
        .child(bar)
        .when(count > 1, |v| v.child(side(true)).child(side(false)))
        .into_element()
}

/// `artifact` as it is: a picture to zoom; on this Mac a page, a PDF or a
/// video drawn from its file, anything else its kind and its app; on
/// another computer, fetched as the explorer's files are.
fn shown(artifact: &Artifact) -> AnyElement {
    let path = artifact.path.clone();
    let here = store::on_this_mac();
    if artifact.kind == "image" && here {
        return crate::ui::shared::modals::desktop_picture(format!("file://{path}"));
    }
    let ext = artifact.extension.trim_start_matches('.').to_ascii_lowercase();
    let inner: AnyElement = if !here {
        crate::ui::shared::preview::file_preview(path).into_element()
    } else if artifact.kind == "page" || matches!(ext.as_str(), "html" | "htm") {
        // Its own page, scripts off as every preview's.
        match std::fs::read(&path) {
            Ok(bytes) => {
                use base64::Engine as _;
                let url = format!("data:text/html;charset=utf-8;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes));
                web_view(url).java_script_enabled(false).incognito(true).flex_1().into_element()
            }
            Err(e) => kind_only(artifact, Some(e.to_string())),
        }
    } else if ext == "pdf" && cfg!(any(target_os = "macos", target_os = "ios")) {
        native(crate::platform::PDF_VIEW).prop("path", nsh_core::JsonValue::String(path)).flex_1().into_element()
    } else if artifact.kind == "video" {
        video(crate::ui::shared::preview::file_url(std::path::Path::new(&path))).flex_1().into_element()
    } else {
        kind_only(artifact, None)
    };
    // In a sheet of the page's colour, the arrows' room on either side.
    view()
        .flex_1()
        .bg(AdaptiveColor::rgb(0x000000, 0x000000).opacity(0.55))
        .pt(px(64.0))
        .pb(sp(S6))
        .px(px(72.0))
        .child(view().flex_1().rounded(px(R_LG)).overflow_hidden().bg(SURFACE0()).child(inner))
        .into_element()
}

/// A file this preview does not draw: its kind, its name, why, and its app.
fn kind_only(artifact: &Artifact, why: Option<String>) -> AnyElement {
    let opened = artifact.path.clone();
    view()
        .flex_1()
        .items_center()
        .justify_center()
        .gap(sp(S3))
        .p(sp(S6))
        .child(text(badge(artifact)).text_size(px(28.0)).font_weight(FontWeight(700)).font_family(mono_font).text_color(FG_MUTED()))
        .child(text(artifact.name.clone()).text_size(tx(TEXT_BASE)).text_color(FG()).text_center())
        .child(text(why.unwrap_or_else(|| t("This file can't be shown here").to_owned())).text_size(tx(TEXT_SM)).text_color(FG_MUTED()).text_center())
        .child(btn(t("Open in its app"), Variant::Secondary, Sz::Md, None, move || store::open_artifact(&opened)))
        .into_element()
}
