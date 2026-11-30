//! The desktop's settings page: every section, with what only a desktop
//! does (pairing a phone, updating and tuning the service).

use crate::i18n::{t, tf};
use nsh_core::prelude::*;

use crate::store;
use crate::ui::kit::*;
use crate::ui::kit::text;
use crate::ui::shared::settings::*;

/// The settings' sections, as T3 Code's: a list down the left, the one
/// chosen beside it. One long page of fourteen groups was hard to find
/// anything in.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Tab {
    #[default]
    General,
    Appearance,
    Agents,
    Connections,
    Service,
    Maintenance,
}

impl Tab {
    const ALL: [Tab; 6] = [Tab::General, Tab::Appearance, Tab::Agents, Tab::Connections, Tab::Service, Tab::Maintenance];

    fn label(self) -> &'static str {
        match self {
            Tab::General => t("General"),
            Tab::Appearance => t("Appearance"),
            Tab::Agents => t("Agents & models"),
            Tab::Connections => t("Connections"),
            Tab::Service => t("Service"),
            Tab::Maintenance => t("Maintenance"),
        }
    }

    /// A line under the section's title: what is in it.
    fn about(self) -> &'static str {
        match self {
            Tab::General => t("Sending, notifications, keyboard, power and updates."),
            Tab::Appearance => t("Theme, colors, text and layout."),
            Tab::Agents => t("Coding agents, the model new conversations start on, and text generation."),
            Tab::Connections => t("This host, this Mac's service and spaces, and the devices paired with it."),
            Tab::Service => t("How the host's agents behave."),
            Tab::Maintenance => t("Storage, diagnostics and logs."),
        }
    }

    fn icon(self) -> Icon {
        match self {
            Tab::General => Icon::Settings2,
            Tab::Appearance => Icon::Eye,
            Tab::Agents => Icon::Bot,
            Tab::Connections => Icon::Server,
            Tab::Service => Icon::Cpu,
            Tab::Maintenance => Icon::Wrench,
        }
    }
}

/// The section shown, kept while the app runs: settings open where they
/// were left.
#[derive(Clone, Copy, Default, PartialEq)]
struct Shown(Tab);

pub(crate) fn settings(compact: bool) -> impl IntoElement {
    let tab = computed(|| global::<Shown>().get().0);
    let content = view().flex_1().child(dynamic(move || {
        let tab = tab.get();
        Some(untracked(move || page_about(compact, tab.label(), Some(tab.about()), sections(tab)).into_element()))
    }));
    if compact {
        // A narrow window: the sections a row of buttons over the page.
        let mut row = view().flex_row().flex_wrap().gap(px(4.0)).px(sp(S4)).pt(sp(S2));
        row = row.child(icon_btn(Icon::ArrowLeft, Sz::Sm, t("Back"), store::go_home));
        for t in Tab::ALL {
            row = row.child(nav_item(t, tab, true));
        }
        return view().flex_1().child(row).child(content);
    }
    let mut nav = view()
        .w(px(220.0))
        .flex_shrink_0()
        .px(sp(S2))
        .pt(sp(S6))
        .gap(px(2.0))
        .child(text(t("Settings")).text_size(tx(TEXT_LG)).font_weight(nsh_core::element::FontWeight(500)).px(sp(S2)).pb(sp(S3)));
    for t in Tab::ALL {
        nav = nav.child(nav_item(t, tab, false));
    }
    view().flex_1().flex_row().child(nav).child(content)
}

/// A section's entry in the list (a button of the row, on a narrow window).
fn nav_item(tab: Tab, shown: Memo<Tab>, compact: bool) -> impl IntoElement {
    let on = computed(move || shown.get() == tab);
    nsh_base::button()
        .on_press(move || global::<Shown>().set(Shown(tab)))
        .accessibility_label(tab.label())
        .flex_row()
        .items_center()
        .gap(sp(S2))
        .h(px(if compact { 28.0 } else { 32.0 }))
        .px(sp(S2))
        .rounded(px(R_MD))
        .bg(move || if on.get() { highlight() } else { tint(FG(), 0.0) })
        .hover(|s| s.bg(highlight()))
        .child(icon(tab.icon(), 15.0).text_color(move || if on.get() { FG() } else { FG_MUTED() }))
        .child(
            text(tab.label())
                .text_size(tx(TEXT_SM))
                .text_color(move || if on.get() { FG() } else { FG_MUTED() }),
        )
}

/// What a section holds.
fn sections(tab: Tab) -> View {
    match tab {
        Tab::General => view()
            .child(section(t("Sending"), sending_card()))
            .child(section(t("Notifications"), notifications_card()))
            .child(section(t("Keyboard"), shortcuts_card()))
            .child(section(t("Links"), links_card()))
            .when(cfg!(target_os = "macos"), |v| v.child(section(t("Dictation"), dictation_card())))
            .child(section(t("Power"), keep_awake_card()))
            .child(when(crate::update::can_check, || section(t("Updates"), updates_card()))),
        Tab::Appearance => appearance_sections(),
        Tab::Agents => view()
            .child(section(t("Coding agents"), crate::ui::shared::agents::agents_card(true)))
            .child(section(t("New conversations"), crate::ui::shared::settings::default_model_card()))
            .child(section(t("Text generation"), text_generation_card())),
        Tab::Connections => view()
            .child(section(
                t("Host"),
                host_card()
                    .child(row(
                        t("Pair a device"),
                        t("Reach this host from your phone through the encrypted relay"),
                        btn(t("Pair…"), Variant::Outline, Sz::Sm, Some(Icon::Link2), store::open_pairing),
                        false,
                    ))
                    .child(relay_row())
                    // Inside Sophon, the service updates with Sophon ("Updates").
                    .when(!store::service_in_sophon(), |v| v.child(if store::service_bundled() {
                        // The desktop app updates its own service.
                        row(
                            t("Update service"),
                            t("The service comes with the desktop daemon app and updates with it"),
                            view(),
                            false,
                        )
                    } else {
                        row(
                            t("Update service"),
                            t("Installs the latest service release; Sophon reconnects on its own"),
                            btn(t("Update"), Variant::Outline, Sz::Sm, Some(Icon::ArrowDown), store::update_daemon),
                            false,
                        )
                    })),
            ))
            .child(section(t("This Mac"), card().child(row(
                t("Run agents on this Mac"),
                t("Off: this Mac only connects to other computers, and starts no service of its own"),
                switch(store::local_service, store::set_local_service).accessibility_label(t("Run agents on this Mac")),
                true,
            ))))
            .child(when(store::local_service, || section(t("Spaces"), spaces_card())))
            .child(section(t("Devices"), devices_card())),
        Tab::Service => view().child(section(t("Host behavior"), behavior_card())),
        Tab::Maintenance => view()
            .child(section(t("Storage"), storage_card()))
            .child(section(
                t("Diagnostics"),
                card()
                    .child(row(
                        t("Copy diagnostics"),
                        t("Versions, when the service started and stopped and why, and the end of Sophon's logs, to paste into a report. Nothing is sent"),
                        btn(t("Copy"), Variant::Outline, Sz::Sm, Some(Icon::Copy), store::copy_diagnostics),
                        true,
                    ))
                    .child(row(
                        t("Logs"),
                        t("sophon.log and connection.log, in Sophon's folder"),
                        btn(t("Show in Finder"), Variant::Outline, Sz::Sm, Some(Icon::FolderOpen), store::open_logs),
                        false,
                    )),
            )),
    }
}

/// The spaces on this Mac: each one's name, folder, port and whether its
/// service runs, to rename, switch to or remove; and a new one.
fn spaces_card() -> impl IntoElement {
    card().child(dynamic(|| {
        let spaces = store::spaces();
        let current = store::current_host().map(|h| h.id);
        let mine = store::my_space_label().unwrap_or_else(|| t("My space").to_owned());
        Some(untracked(move || {
            let home = std::env::var("HOME").unwrap_or_default();
            let short = |p: &std::path::Path| {
                let p = p.to_string_lossy().into_owned();
                match p.strip_prefix(&home) {
                    Some(rest) => format!("~{rest}"),
                    None => p,
                }
            };
            let detail = |folder: &std::path::Path, port: Option<u16>, running: bool| {
                let mut parts = vec![short(folder)];
                if let Some(port) = port {
                    parts.push(tf("port {}", &[&port.to_string()]));
                }
                parts.push(if running { t("Running").to_owned() } else { t("Stopped").to_owned() });
                parts.join(" · ")
            };
            let switch_btn = |id: Option<String>, here: bool| -> AnyElement {
                if here {
                    text(t("In use")).text_size(tx(TEXT_SM)).text_color(FG_MUTED()).into_element()
                } else {
                    btn(t("Switch"), Variant::Outline, Sz::Sm, None, move || store::switch_host(id.clone())).into_element()
                }
            };
            let first = crate::spaces::home_of_first();
            let mut c = view().child(row(
                mine.clone(),
                detail(&first, crate::spaces::port_of(&first).or(Some(6767)), true),
                view()
                    .flex_row()
                    .items_center()
                    .gap(sp(S1))
                    .child(switch_btn(None, current.is_none()))
                    .child(icon_btn(Icon::Pencil, Sz::Sm, t("Rename"), move || {
                        store::open_modal(store::Modal::RenameMySpace { name: store::settings().my_space_name.unwrap_or_default() })
                    })),
                true,
            ));
            for h in spaces {
                let Some(folder) = crate::spaces::home_of(&h.url) else { continue };
                let here = current.as_deref() == Some(h.id.as_str());
                let (rename_id, rename_name) = (h.id.clone(), h.label());
                let (remove_id, remove_name, remove_folder) = (h.id.clone(), h.label(), short(&folder));
                let (cap_home, cap_name) = (folder.to_string_lossy().into_owned(), h.label());
                // Its month against its cap, when it has one.
                let mut details = detail(&folder, crate::spaces::port_of(&folder), crate::spaces::running(&folder));
                if let Some(s) = crate::space_limits::spend(&cap_home) {
                    details.push_str(&format!(" · {}", tf("${} of ${} this month", &[&format!("{:.2}", s.spent), &format!("{:.0}", s.cap)])));
                    if s.over() {
                        details.push_str(&format!(" · {}", t("limit reached")));
                    }
                } else if let Some(cap) = crate::space_limits::caps().get(&cap_home) {
                    details.push_str(&format!(" · {}", tf("limit ${} a month", &[&format!("{cap:.0}")])));
                }
                c = c.child(row(
                    h.label(),
                    details,
                    view()
                        .flex_row()
                        .items_center()
                        .gap(sp(S1))
                        .child(switch_btn(Some(h.id.clone()), here))
                        .child(icon_btn(Icon::Pencil, Sz::Sm, t("Rename"), move || {
                            store::open_modal(store::Modal::RenameHost { id: rename_id.clone(), name: rename_name.clone() })
                        }))
                        .child(icon_btn(Icon::Activity, Sz::Sm, t("Monthly limit"), move || {
                            store::open_modal(store::Modal::SpaceCap { home: cap_home.clone(), name: cap_name.clone() })
                        }))
                        .child(icon_btn(Icon::Trash2, Sz::Sm, t("Remove space"), move || {
                            store::open_modal(store::Modal::RemoveSpace { id: remove_id.clone(), name: remove_name.clone(), folder: remove_folder.clone() })
                        })),
                    false,
                ));
            }
            c.child(row(
                t("New space"),
                t("Its own projects, conversations and schedules, for another person or another kind of work"),
                btn(t("New space…"), Variant::Outline, Sz::Sm, Some(Icon::FolderPlus), || store::open_modal(store::Modal::CreateSpace)),
                false,
            ))
            .into_element()
        }))
    }))
}

/// The devices that reach this Mac through its bridge, over the LAN or the
/// relay: those connected now (each can be cut off) and those paired (each
/// can be forgotten), and unpairing everything, the QR's tokens included.
/// A device paired before the bridge had its place at the relay may still
/// reach a service's own relay, which this does not see.
fn devices_card() -> impl IntoElement {
    crate::lan::load_devices();
    card().child(dynamic(|| {
        let connected = crate::lan::connected();
        let paired = crate::lan::paired();
        Some(untracked(move || {
            let mut c = view();
            let mut first = true;
            let mut line = |c: View, label: String, hint: String, control: AnyElement| {
                let r = row(label, hint, control, first);
                first = false;
                c.child(r)
            };
            for d in &connected {
                let conn = d.conn;
                // Its pairing of its own, if it has one: its folder is set there.
                let own = d.device_id.as_ref().and_then(|id| paired.iter().find(|p| p.id == *id)).cloned();
                let mut hint = {
                    let how = if d.relayed {
                        t("Connected now, through the relay")
                    } else if d.p2p {
                        t("Connected now, peer to peer")
                    } else {
                        t("Connected now, over the LAN")
                    };
                    match &d.space {
                        Some(space) => format!("{how} · {space}"),
                        None => how.to_owned(),
                    }
                };
                if let Some(f) = own.as_ref().and_then(|p| p.folder.as_ref()) {
                    hint.push_str(&format!(" · {}", tf("only {}", &[f])));
                }
                let mut controls = view().flex_row().gap(sp(S1));
                if let Some(p) = own {
                    let label = if p.folder.is_some() { t("Folder…") } else { t("Limit to a folder…") };
                    controls = controls.child(btn(label, Variant::Outline, Sz::Sm, None, move || {
                        store::open_modal(store::Modal::DeviceFolder { id: p.id.clone(), name: p.name.clone(), folder: p.folder.clone() })
                    }));
                }
                c = line(
                    c,
                    d.device.clone(),
                    hint,
                    controls.child(btn(t("Disconnect"), Variant::Outline, Sz::Sm, None, move || crate::lan::disconnect(conn))).into_element(),
                );
            }
            for p in paired.iter().filter(|p| !connected.iter().any(|c| c.device_id.as_deref() == Some(p.id.as_str()))) {
                let id = p.id.clone();
                let (fid, fname, ffolder) = (p.id.clone(), p.name.clone(), p.folder.clone());
                let mut hint = match &p.space {
                    Some(space) => format!("{} · {space}", t("Paired")),
                    None => t("Paired").to_owned(),
                };
                if let Some(f) = &p.folder {
                    hint.push_str(&format!(" · {}", tf("only {}", &[f])));
                }
                c = line(
                    c,
                    p.name.clone(),
                    hint,
                    view()
                        .flex_row()
                        .gap(sp(S1))
                        .child(btn(if p.folder.is_some() { t("Folder…") } else { t("Limit to a folder…") }, Variant::Outline, Sz::Sm, None, move || {
                            store::open_modal(store::Modal::DeviceFolder { id: fid.clone(), name: fname.clone(), folder: ffolder.clone() })
                        }))
                        .child(btn(t("Remove"), Variant::Outline, Sz::Sm, None, move || crate::lan::revoke(&id)))
                        .into_element(),
                );
            }
            if connected.is_empty() && paired.is_empty() {
                c = line(c, t("No device connected").to_owned(), t("Phones on this network find this Mac and ask to pair; you allow each one here").to_owned(), view().into_element());
            }
            c.child(row(
                t("Unpair every device"),
                t("Devices paired by QR code or on the LAN must pair again"),
                btn(t("Unpair all…"), Variant::Outline, Sz::Sm, None, || store::open_modal(store::Modal::RevokeDevices)),
                false,
            ))
            .into_element()
        }))
    }))
}

/// The relay this Mac's service registers with, for phones away from home:
/// the default one, or the user's own (a Cloudflare Worker, a server).
/// It applies when the service restarts; pair the phone again after.
fn relay_row() -> impl IntoElement {
    let value = signal(crate::daemon::connection::relay_endpoint().unwrap_or_default());
    let saved = signal(value.get_untracked());
    let local = computed(|| store::current_host().is_none());
    when(local, move || {
        view()
            .px(sp(S4))
            .py(sp(S4))
            .gap(sp(S2))
            .border_t_1()
            .border_color(BORDER())
            .child(text(t("Relay server")).text_size(tx(TEXT_BASE)))
            .child(
                text(t("Enter your relay address for access away from home. Leave empty for LAN only."))
                    .text_size(tx(TEXT_SM))
                    .text_color(FG_MUTED()),
            )
            .child(
                view()
                    .flex_row()
                    .items_center()
                    .gap(sp(S2))
                    .child(
                        field()
                            .flex_1()
                            .min_w(px(0.0))
                            .value(move || value.get())
                            .on_change(move |v: &str| value.set(v.to_owned()))
                            .placeholder("relay.example.com:443")
                            .font_family(mono_font)
                            .text_size(tx(TEXT_SM)),
                    )
                    .child(
                        btn(t("Save"), Variant::Outline, Sz::Sm, None, move || {
                            match crate::daemon::connection::set_relay_endpoint(&value.get_untracked()) {
                                Ok(()) => {
                                    saved.set(value.get_untracked());
                                    store::open_modal(store::Modal::RestartDaemon);
                                }
                                Err(e) => store::notify(e),
                            }
                        })
                        .disabled(move || value.get() == saved.get()),
                    ),
            )
    })
}

/// The running version and a check for a newer one now: Sophon looks every
/// hour by itself, which is a wait right after a release.
fn updates_card() -> View {
    use crate::update::{self, Phase};
    let st = computed(update::state);
    card().child(row(
        move || SharedString::from(tf("Sophon {}", &[&st.with(|s| s.current.clone())])),
        move || {
            let s = st.get();
            SharedString::from(match (&s.phase, &s.version) {
                _ if s.checking => t("Checking…").to_owned(),
                (Phase::Idle, _) => match &s.checked {
                    Some(Ok(())) => t("This is the newest version").to_owned(),
                    Some(Err(e)) => tf("Could not check: {}", &[e]),
                    None => t("Sophon looks for a newer version every hour").to_owned(),
                },
                (Phase::Downloading(_), Some(v)) => tf("Downloading {}…", &[v]),
                (Phase::Failed(e), _) => tf("The update failed: {}", &[e]),
                (_, Some(v)) => tf("Version {} is available: the sidebar offers it", &[v]),
                _ => String::new(),
            })
        },
        btn(t("Check for updates"), Variant::Outline, Sz::Sm, Some(Icon::RotateCw), update::check_now)
            .disabled(move || st.with(|s| s.checking || !matches!(s.phase, Phase::Idle))),
        true,
    ))
}
