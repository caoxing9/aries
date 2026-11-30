//! An agent's pane, on both platforms: the bar with its actions, the
//! conversation, and the composer floating over it; and the draft of a new
//! agent in the open workspace.

use crate::i18n::{t, tf};
use nsh_core::prelude::*;

use super::{
    composer::{self, Target},
    timeline,
};
use crate::store;
use crate::ui::kit::text;
use crate::ui::kit::*;

/// `bar`: the thin bar of the agent's actions (the phone has them in its
/// header instead).
pub(crate) fn agent_pane(bar: bool) -> impl IntoElement {
    let agent = computed(store::selected_agent);
    // On the phone the composer floats over the conversation, which
    // scrolls under the glass and with the keyboard; on the desktop the
    // conversation ends above it, so its scroll bar does too.
    view()
        .flex_1()
        // A drag choosing the conversation's words may be let go anywhere
        // in the pane: its end is watched here, not by the list alone.
        .when(!MOBILE, |v| v.on_mouse_move(timeline::pane_pointer).on_mouse_up(timeline::pane_let_go))
        .when(bar, |v| v.child(agent_bar(agent)))
        .when(MOBILE, |v| v.child(timeline::find_bar()))
        // On the phone a tap on the conversation (not on something in it
        // that takes taps) puts the keyboard away, as Messages does.
        .child(
            view()
                .flex_1()
                .when(MOBILE, |v| v.on_press(|_: &PressEvent| dismiss_keyboard()))
                .child(timeline::timeline())
                // This device's copy shows while the host says what came since.
                .child(when(store::timeline_syncing, || {
                    view()
                        .absolute()
                        .top(sp(S2))
                        .left(px(0.0))
                        .right(px(0.0))
                        .items_center()
                        .pointer_events(nsh_core::PointerEvents::BoxNone)
                        .child(glass_strong(view()).rounded(px(R_FULL)).pl(sp(S1)).pr(sp(S3)).py(px(2.0)).child(working(t("Syncing…"))))
                }))
                // The desktop's find panel floats over the conversation.
                .when(!MOBILE, |v| v.child(timeline::find_bar())),
        )
        .child(
            view()
                .when(MOBILE, |v| {
                    v.absolute()
                        .left(px(0.0))
                        .right(px(0.0))
                        .bottom(px(0.0))
                        // The conversation leaves room for all of it.
                        .on_layout(|b: &nsh_core::Bounds<nsh_core::Points>| store::set_floating_foot(b.size.height.0))
                        // Behind it, the page fading in from a little over its
                        // top (Messages', ChatGPT's): the conversation scrolled
                        // under it fades out rather than running through the
                        // pet, the capsule and the tasks' line.
                        .child(
                            view()
                                .absolute()
                                .top(px(-S6))
                                .left(px(0.0))
                                .right(px(0.0))
                                .bottom(px(0.0))
                                .pointer_events(nsh_core::PointerEvents::None)
                                .bg_linear_to_b()
                                .gradient_from(tint(SURFACE0(), 0.0))
                                .gradient_via(tint(SURFACE0(), 0.94))
                                .gradient_to(SURFACE0()),
                        )
                })
                .px(px(if MOBILE { S2 } else { S6 }))
                .pb(px(if MOBILE { S2 } else { S4 }))
                .child(timeline::tracks())
                .child(timeline::permissions())
                // What is queued, over what the agent does now: that line
                // stays by the composer.
                .child(composer::queue_track(true))
                // The pet, and what the agent does now, over the composer.
                // The phone's pet and capsule over its composer; the desktop
                // says what the agent is at at the conversation's end.
                .when(MOBILE, |v| v.child(super::activity::bar()))
                // Near a plan's limit, a word over the composer (Claude Code's).
                .when(!MOBILE, |v| v.child(composer::limit_banner()))
                .child(composer::composer(Target::Agent, t("Message the agent…"))),
        )
}

/// A thin bar over the conversation: the agent's provider and actions.
fn agent_bar(agent: Memo<Option<crate::daemon::Agent>>) -> impl IntoElement {
    view().flex_row().items_center().h(px(36.0)).px(sp(S6)).child(view().flex_1()).child(agent_tools_of(agent))
}

/// The open agent's state and actions in a row: its provider and status,
/// the context meter, outline, find and the menu. The desktop puts them at
/// the end of the tab strip.
pub(crate) fn agent_tools() -> impl IntoElement {
    agent_tools_of(computed(store::selected_agent))
}

fn agent_tools_of(agent: Memo<Option<crate::daemon::Agent>>) -> impl IntoElement {
    let label = computed(move || {
        agent.with(|a| {
            a.as_ref()
                .map(|a| {
                    let provider = store::provider(&a.provider).map(|p| p.label).unwrap_or_else(|| a.provider.clone());
                    format!("{provider} · {}", Status::of_agent(&a.status, !a.pending.is_empty()).label())
                })
                .unwrap_or_default()
        })
    });
    view()
        .flex_row()
        .items_center()
        .gap(sp(S2))
        .min_w(px(0.0))
        .child(text(move || label.get()).text_size(tx(TEXT_SM)).text_color(FG_FAINT()).number_of_lines(1).flex_shrink(1.0))
        // The desktop's is beside the send button (`composer::meters`).
        // (The context is the composer's, beside Send.)
        .child(view().w(sp(S1)))
        // The phone's outline; the desktop has the rail beside the
        // conversation (`timeline::turn_rail`).
        .when(MOBILE, |v| v.child(dropup_or_down_outline()))
        .child(icon_btn(Icon::Search, Sz::Sm, t("Find in conversation"), store::toggle_find))
        .child(
            dropdown(
                view()
                    .w(px(26.0))
                    .h(px(26.0))
                    .items_center()
                    .justify_center()
                    .rounded(px(R_FULL))
                    .hover(|s| s.bg(highlight()))
                    .child(icon(Icon::Ellipsis, 16.0).text_color(FG_MUTED())),
            )
            .align(nsh_core::overlay::Align::End)
            .child(agent_actions(agent)),
        )
}

/// The open agent's actions, as menu rows: fork, rename, stop, archive.
pub(crate) fn agent_actions(agent: Memo<Option<crate::daemon::Agent>>) -> impl IntoElement {
    view().child(dynamic(move || {
        let a = agent.get()?;
        Some(untracked(move || {
            let (stop, archive, rename) = (a.is_running(), a.id.clone(), a.id.clone());
            let title = a.title.clone();
            let mut menu = view()
                .child(menu_row(t("Fork into new agent"), Some(Icon::GitCompare), None, false, store::fork_selected))
                .child(menu_row(t("Rename"), Some(Icon::Pencil), None, false, move || {
                    store::open_modal(store::Modal::RenameAgent { id: rename.clone(), name: title.clone() })
                }));
            // Its sub-agents, ended ones too: listed over the composer.
            let subs = store::subagents(&a.id).len();
            if subs > 0 {
                let (parent, shown) = (a.id.clone(), store::subagents_shown(&a.id));
                let label = if shown { tf("Hide sub-agents · {}", &[&subs.to_string()]) } else { tf("Show sub-agents · {}", &[&subs.to_string()]) };
                menu = menu.child(menu_row(label, Some(Icon::Bot), None, false, move || store::toggle_subagents(&parent)));
            }
            if stop {
                menu = menu.child(menu_row(t("Stop"), Some(Icon::Square), None, false, store::stop_selected));
            }
            menu.child(menu_row_danger(t("Archive agent"), Icon::Archive, move || store::archive_agent(&archive)))
                .into_element()
        }))
    }))
}

/// A new agent in this workspace.
pub(crate) fn draft_pane() -> AnyElement {
    let form = computed(store::form);
    if MOBILE {
        // The phone: an empty conversation (the header already says
        // "New agent"): the mark and where it runs in the middle, the
        // composer at the foot where the conversation's sits.
        let line = move || {
            form.with(|f| {
                f.error.clone().unwrap_or_else(|| {
                    if f.busy {
                        t("Starting…").into()
                    } else {
                        let dir = f.path.trim_end_matches('/').rsplit('/').next().unwrap_or(&f.path).to_owned();
                        tf("Runs in {}", &[&dir])
                    }
                })
            })
        };
        return view()
            .flex_1()
            .child(
                view()
                    .flex_1()
                    .items_center()
                    .justify_center()
                    .gap(sp(S3))
                    .child(mark(48.0, Lift::Flat))
                    .child(
                        text(line)
                            .px(sp(S8))
                            .text_size(tx(TEXT_SM))
                            .text_color(move || if form.with(|f| f.error.is_some()) { DANGER } else { FG_MUTED() })
                            .text_center()
                            .number_of_lines(2),
                    ),
            )
            .child(view().px(sp(S2)).pb(sp(S2)).child(composer::composer(Target::Form, t("What should the agent do?"))))
            .into_element();
    }
    view()
        .flex_1()
        .justify_center()
        .px(px(if MOBILE { S3 } else { S6 }))
        .pb(sp(S8))
        .gap(sp(S3))
        .child(
            view()
                .w_full()
                .max_w(px(CONTENT_MAX_WIDTH()))
                .self_center()
                .px(sp(S2))
                .child(page_title(t("New agent"))),
        )
        .child(composer::composer(Target::Form, t("What should the agent do?")))
        .child(composer::hint(move || {
            form.with(|f| {
                f.error.clone().map(|e| (e, true)).or_else(|| {
                    if f.busy {
                        Some((t("Starting…").into(), false))
                    } else if let Some((_, from)) = &f.context {
                        Some((tf("Continues from “{}” · runs in {}", &[&from, &f.path]), false))
                    } else {
                        None
                    }
                })
            })
        }))
        .into_element()
}

/// The outline: the conversation's prompts, to jump to.
pub(crate) fn dropup_or_down_outline() -> impl IntoElement {
    dropdown(
        view()
            .w(sp(CONTROL_SM))
            .h(sp(CONTROL_SM))
            .items_center()
            .justify_center()
            .rounded(px(R_FULL))
            .hover(|s| s.bg(highlight()))
            .label(t("Outline"))
            .child(icon(Icon::ListTodo, 15.0).text_color(FG_MUTED())),
    )
    .align(nsh_core::overlay::Align::End)
    .child(dynamic(|| {
        let prompts = store::prompts();
        Some(untracked(move || {
            let mut list = view().child(menu_heading(t("Your messages")));
            if prompts.is_empty() {
                list = list.child(menu_row(t("No messages yet"), None, None, false, || {}).disabled(true));
            }
            for (row, text) in prompts.clone() {
                list = list.child(menu_row(text, None, None, false, move || store::scroll_timeline_to(row)));
            }
            menu_scroll(380.0, list).into_element()
        }))
    }))
}


/// Where the agent works, under the composer at its left (the desktop's):
/// the computer, the folder and branch, and the uncommitted changes (a
/// press shows them). Plain, no frame.
pub(crate) fn context_bar() -> impl IntoElement {
    let ws = computed(store::current_workspace);
    let host = computed(|| {
        let named = store::current_host().map(|h| h.label());
        match store::conn() {
            store::Conn::Connected { hostname, .. } => named.unwrap_or(if hostname.is_empty() { t("This Mac").into() } else { hostname }),
            _ => named.unwrap_or_else(|| t("This Mac").into()),
        }
    });
    let folder = computed(move || {
        ws.with(|w| w.as_ref().map(|w| w.directory.trim_end_matches('/').rsplit('/').next().unwrap_or_default().to_owned()).unwrap_or_default())
    });
    let branch = computed(move || ws.with(|w| w.as_ref().and_then(|w| w.branch.clone())));
    let diff = computed(move || ws.with(|w| w.as_ref().map(|w| (w.additions, w.deletions)).unwrap_or_default()));
    let item = |glyph: Icon, label: Memo<String>| {
        view()
            .flex_row()
            .items_center()
            .gap(px(6.0))
            .min_w(px(0.0))
            .flex_shrink(1.0)
            .child(icon(glyph, 14.0).text_color(FG_MUTED()))
            .child(
                text(move || label.get())
                    .text_size(tx(TEXT_SM))
                    .text_color(FG_MUTED())
                    .number_of_lines(1)
                    .flex_shrink(1.0)
                    .min_w(px(0.0)),
            )
    };
    view()
        .flex_row()
        .items_center()
        .gap(sp(S3))
        .flex_1()
        .min_w(px(0.0))
        .pl(sp(S2))
        .pr(sp(S2))
        // Nothing past its edge: a long name ends in an ellipsis.
        .overflow_hidden()
        .child(item(Icon::Monitor, host))
        .child(item(Icon::Folder, folder))
        .child(dynamic(move || {
            branch.get()?;
            Some(untracked(move || {
                view()
                    .flex_row()
                    .items_center()
                    .gap(sp(S3))
                    .min_w(px(0.0))
                    .flex_shrink(1.0)
                    .child(item(Icon::GitBranch, computed(move || branch.get().unwrap_or_default())))
                    .into_element()
            }))
        }))
        .child(dynamic(move || {
            let (add, del) = diff.get();
            (add + del > 0).then(|| {
                untracked(move || {
                    nsh_base::button()
                        .on_press(|| if MOBILE { store::open_modal(store::Modal::ChangedFiles) } else { store::show_changes() })
                        .accessibility_label(t("Show changes"))
                        .flex_row()
                        .items_center()
                        .gap(px(6.0))
                        .h(px(24.0))
                        .px(sp(S2))
                        .rounded(px(R_MD))
                        .bg(tint(SUCCESS, 0.08))
                        .hover(|s| s.bg(tint(SUCCESS, 0.14)))
                        .child(text(format!("+{add}")).text_size(tx(TEXT_SM)).font_family(mono_font).text_color(SUCCESS))
                        .child(text(format!("−{del}")).text_size(tx(TEXT_SM)).font_family(mono_font).text_color(DANGER))
                        .into_element()
                })
            })
        }))
}
