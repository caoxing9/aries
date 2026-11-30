//! The desktop shell: a pinned sidebar of projects and
//! workspaces beside the main surface on wide windows; on narrow ones, one
//! at a time. What only the desktop has (tabs, the explorer, git, terminals,
//! new workspaces, history, schedules, shortcuts) lives here.

pub(crate) mod artifacts;
mod explorer;
mod file_pane;
mod history;
mod home;
mod new_workspace;
mod plugins;
mod schedules;
mod settings;
pub(crate) mod shortcuts;
mod sidebar;
mod terminal;
mod workspace;

use crate::i18n::t;
use nsh_core::{element::desktop::title_bar, prelude::*};

use crate::store::{self, Screen};
use crate::ui::{kit::*, shared::{modals, notice}};

/// The compact / wide boundary.
const SPLIT_WIDTH: f32 = 600.0;

#[derive(Clone, Copy, PartialEq)]
enum Layout {
    Split,
    Sidebar,
    Main,
}

pub(crate) fn shell() -> impl IntoElement {
    if is_desktop() {
        shortcuts::bind();
    }
    let layout = computed(|| {
        if window().width >= px(SPLIT_WIDTH) {
            Layout::Split
        } else if store::screen() == Screen::Home {
            Layout::Sidebar
        } else {
            Layout::Main
        }
    });
    // The safe area keeps content clear of the status bar, the Dynamic
    // Island and the home indicator; the ambient light still fills them.
    view()
        .flex_1()
        .p_safe_area()
        .text_color(FG())
        // Files dragged from Finder, a chat app or a browser: the whole
        // window takes them, for the composer on screen.
        .on_file_drag_enter(|| crate::ui::shared::composer::dragging_over(true))
        .on_file_drag_leave(|| crate::ui::shared::composer::dragging_over(false))
        .on_file_drop(|e: &nsh_core::element::FileDropEvent| crate::ui::shared::composer::dropped_files(&e.uris, &e.files))
        .child(ambient())
        .child(modals::modal_layer())
        .child(dynamic(move || {
        let layout = layout.get();
        Some(untracked(move || match layout {
            Layout::Split => {
                let hidden = computed(store::sidebar_hidden);
                view()
                    .flex_1()
                    .flex_row()
                    .child(
                        // Always mounted: hiding eases its width to zero,
                        // the glass inside keeps its own and slides out.
                        view()
                            .flex_shrink_0()
                            .items_end()
                            .overflow_hidden()
                            .w(move || Length::from(px(if hidden.get() { 0.0 } else { store::sidebar_width() })))
                            .opacity(move || if hidden.get() { 0.0_f32 } else { 1.0 })
                            .transition_opacity()
                            .child(
                                // Flush with the window, as a macOS sidebar: the
                                // traffic lights sit on it, not across an edge.
                                view()
                                    .child(chrome_strip())
                                    .child(sidebar::sidebar().flex_1())
                                    .flex_1()
                                    .w(move || Length::from(px(store::sidebar_width())))
                                    .flex_shrink_0()
                                    .bg(glass_fill())
                                    .backdrop_blur(px(GLASS_BLUR))
                                    .backdrop_saturate(1.7)
                                    .border_r_1()
                                    .border_color(tint(BORDER(), 0.7)),
                            ),
                    )
                    .child(dynamic(move || (!hidden.get()).then(|| untracked(|| resize_handle().into_element()))))
                    .child(
                        view()
                            .flex_1()
                            .min_w(px(0.0))
                            .child(chrome_strip())
                            .child(main(false)),
                    )
                    .into_element()
            }
            Layout::Sidebar => view()
                .flex_1()
                .child(sidebar::sidebar().bg(SIDEBAR()).flex_1())
                .child(notice::notice_bar(computed(|| Length::from(px(title_bar().top.0 + S2)))))
                .into_element(),
            Layout::Main => main(true).into_element(),
        }))
    }))
    .child(sidebar_toggle())
    .child(quit_hint())
    .child(edge_cursors())
}

/// The window's edges and corners show the resize pointers: the app's
/// content reaches every edge, and its own pointers would cover the
/// system's there. Thin strips over the frame's resize zone, which the
/// system takes the presses of.
fn edge_cursors() -> impl IntoElement {
    const EDGE: f32 = 4.0;
    const CORNER: f32 = 12.0;
    let strip = |cursor: Cursor| view().absolute().cursor(cursor).window_drag(false);
    view()
        .absolute()
        .top(px(0.0))
        .bottom(px(0.0))
        .left(px(0.0))
        .right(px(0.0))
        .pointer_events(PointerEvents::BoxNone)
        .child(strip(Cursor::ColResize).left(px(0.0)).top(px(CORNER)).bottom(px(CORNER)).w(px(EDGE)))
        .child(strip(Cursor::ColResize).right(px(0.0)).top(px(CORNER)).bottom(px(CORNER)).w(px(EDGE)))
        .child(strip(Cursor::RowResize).top(px(0.0)).left(px(CORNER)).right(px(CORNER)).h(px(EDGE)))
        .child(strip(Cursor::RowResize).bottom(px(0.0)).left(px(CORNER)).right(px(CORNER)).h(px(EDGE)))
        .child(strip(Cursor::NwseResize).top(px(0.0)).left(px(0.0)).w(px(CORNER)).h(px(CORNER)))
        .child(strip(Cursor::NwseResize).bottom(px(0.0)).right(px(0.0)).w(px(CORNER)).h(px(CORNER)))
        .child(strip(Cursor::NeswResize).top(px(0.0)).right(px(0.0)).w(px(CORNER)).h(px(CORNER)))
        .child(strip(Cursor::NeswResize).bottom(px(0.0)).left(px(0.0)).w(px(CORNER)).h(px(CORNER)))
}

/// "Press ⌘Q again to quit", over the middle of the window while a second
/// press would quit (Chrome's hint).
fn quit_hint() -> impl IntoElement {
    let hint = computed(store::quit_hint);
    view()
        .absolute()
        .top(px(0.0))
        .bottom(px(0.0))
        .left(px(0.0))
        .right(px(0.0))
        .items_center()
        .justify_center()
        .pointer_events(PointerEvents::None)
        .child(
            glass_strong(view())
                .px(sp(S6))
                .py(sp(S4))
                .rounded(px(R_LG + 4.0))
                .opacity(move || if hint.get().is_some() { 1.0_f32 } else { 0.0 })
                .transition_opacity()
                .child(
                    crate::ui::kit::text(move || hint.get().map(t).unwrap_or_default())
                        .text_size(tx(TEXT_LG))
                        .font_weight(nsh_core::element::FontWeight(600))
                        .text_color(FG()),
                ),
        )
}

/// The top of the window, where the system title bar was: it drags the
/// window.
fn chrome_strip() -> impl IntoElement {
    let bar = computed(title_bar);
    view().flex_shrink_0().h(move || Length::from(px(bar.get().top.0))).window_drag(true)
}

/// The sidebar toggle, beside the traffic lights over everything: it stays
/// put while the sidebar slides under it.
fn sidebar_toggle() -> impl IntoElement {
    let bar = computed(title_bar);
    let shown = computed(move || bar.get().top.0 > 0.0 && window().width >= px(SPLIT_WIDTH));
    // At the sidebar's right edge while it shows, as Claude's and ChatGPT's
    // are; with the sidebar away, beside the window's buttons, where it
    // brings the sidebar back.
    let left = move || {
        let beside_buttons = bar.get().left.0 + 2.0;
        let at_edge = store::sidebar_width() - 30.0 - S2;
        Length::from(px(if store::sidebar_hidden() { beside_buttons } else { at_edge.max(beside_buttons) }))
    };
    when(shown, move || {
        view()
            .absolute()
            .top(px(0.0))
            .left(left)
            .h(move || Length::from(px(bar.get().top.0)))
            .justify_center()
            .child(icon_btn(Icon::PanelLeft, Sz::Sm, t("Toggle sidebar  ⌘B"), store::toggle_sidebar))
    })
}

/// The sidebar's edge: dragging it sets the width; dragging it far
/// enough in folds the sidebar away (⌘B or the toggle opens it again).
fn resize_handle() -> impl IntoElement {
    let start = signal(0.0f32);
    let hover = signal(false);
    let dragging = signal(false);
    view()
        .w(px(8.0))
        .ml(px(-5.0))
        .mr(px(-3.0))
        .flex_shrink_0()
        .items_center()
        .justify_center()
        .cursor(Cursor::ColResize)
        .window_drag(false)
        .on_mouse_enter(move |_: &MouseEvent| hover.set(true))
        .on_mouse_leave(move |_: &MouseEvent| hover.set(false))
        .claim_touches(TouchClaim::on_start().ask(|request: &ClaimRequest| request.claim()))
        .keep_touches(true)
        .on_responder_grant(move |_: &ResponderEvent| {
            start.set(store::sidebar_width());
            dragging.set(true);
        })
        .on_responder_move(move |e: &ResponderEvent| {
            let w = start.get_untracked() + e.gesture.delta.x.0;
            if w >= store::SIDEBAR_MIN - 60.0 {
                store::set_sidebar_width(w, false);
            }
        })
        .on_responder_release(move |e: &ResponderEvent| {
            dragging.set(false);
            if start.get_untracked() + e.gesture.delta.x.0 < store::SIDEBAR_MIN - 60.0 {
                store::set_sidebar_width(start.get_untracked(), false);
                store::toggle_sidebar();
            } else {
                store::set_sidebar_width(store::sidebar_width(), true);
            }
        })
        .on_responder_terminate(move |_: &ResponderEvent| dragging.set(false))
        .child(
            view()
                .w(px(2.0))
                .h(px(36.0))
                .rounded(px(1.0))
                .bg(move || tint(ACCENT(), if dragging.get() { 0.9 } else if hover.get() { 0.5 } else { 0.0 })),
        )
}

#[derive(Clone, Copy, PartialEq)]
enum Main {
    Home,
    New,
    Settings,
    History,
    Schedules,
    Plugins,
    Extensions,
    Usage,
    Workspace,
    Inbox,
    PullRequest,
}

/// The main surface: the open screen and its notices.
fn main(compact: bool) -> impl IntoElement {
    let which = computed(|| match store::screen() {
        Screen::Home => Main::Home,
        Screen::NewWorkspace => Main::New,
        Screen::Settings => Main::Settings,
        Screen::History => Main::History,
        Screen::Schedules => Main::Schedules,
        Screen::Plugins => Main::Plugins,
        Screen::Extensions => Main::Extensions,
        Screen::Usage => Main::Usage,
        Screen::Workspace(_) => Main::Workspace,
        Screen::Inbox => Main::Inbox,
        Screen::PullRequest { .. } => Main::PullRequest,
    });
    let notice_top = computed(move || {
        let header_inset = if which.get() == Main::Workspace {
            workspace::header_inset(compact)
        } else {
            0.0
        };
        Length::from(px(header_inset + S2))
    });
    view()
        .flex_1()
        .min_w(px(0.0))
        .child(dynamic(move || {
            let which = which.get();
            Some(untracked(move || match which {
                Main::Home => home::home().into_element(),
                Main::New => new_workspace::new_workspace(compact).into_element(),
                Main::Settings => settings::settings(compact).into_element(),
                Main::History => history::history(compact).into_element(),
                Main::Schedules => schedules::schedules(compact).into_element(),
                Main::Plugins => plugins::plugins(compact, crate::daemon::connection::PluginKind::Integration).into_element(),
                Main::Extensions => plugins::plugins(compact, crate::daemon::connection::PluginKind::Plugin).into_element(),
                Main::Usage => crate::ui::shared::usage::usage_page(compact).into_element(),
                Main::Workspace => workspace::workspace(compact).into_element(),
                Main::Inbox => crate::ui::shared::github::inbox_page().into_element(),
                Main::PullRequest => crate::ui::shared::github::pull_request_screen().into_element(),
            }))
        }))
        .child(notice::notice_bar(notice_top))
}

