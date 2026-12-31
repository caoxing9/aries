use super::*;

fn queued_pair() -> (tempfile::TempDir, Shared) {
    let dir = tempfile::tempdir().unwrap();
    crate::config::update(
        dir.path(),
        &json!({"providers":{"codex":{"enabled":false}}}),
    )
    .unwrap();
    let mut host = Host::new(dir.path().to_owned(), State::default()).unwrap();
    host.state.agents.insert(
        "lead".into(),
        json!({"id":"lead","status":"idle","agentToken":"lead-token"}),
    );
    host.state.agents.insert("child".into(), json!({
        "id":"child","provider":"codex","status":"idle","parentAgentId":"lead","cwd":dir.path(),
        "lineage":{"parentAgentId":"lead","notifyParent":false,"wakeGroupId":"batch","isolation":"shared-readonly"}
    }));
    host.orch.active_waiters.insert("lead".into(), 1);
    operation::create_operation(
        &mut host.state,
        Some("first".into()),
        operation::OperationKind::Delegate,
        "lead",
        "child",
        Some("message"),
        operation::DeliveryKind::Dispatched,
        None,
        false,
        Some("batch"),
    );
    for (key, notify) in [("second", true), ("private", false)] {
        operation::create_operation(
            &mut host.state,
            Some(key.into()),
            operation::OperationKind::Followup,
            "lead",
            "child",
            None,
            operation::DeliveryKind::Queued,
            Some(operation::DeliveryMode::Queue),
            notify,
            Some("batch"),
        );
        host.state
            .worker_queues
            .entry("child".into())
            .or_default()
            .push(json!({"operationId":key,"text":"follow up"}));
    }
    assert!(tree::has_active_notifying_subtree(&host.state, "lead"));
    execution::mark_waiting(host.state.agents.get_mut("lead").unwrap());
    (dir, std::rc::Rc::new(std::cell::RefCell::new(host)))
}

fn assert_notice(host: &Host, status: &str) {
    let items = host
        .state
        .inbox
        .get("lead")
        .expect("queued operation must wake the parent");
    assert_eq!(items.len(), 1);
    let item = &items[0];
    assert_eq!(item["workerId"], "child");
    assert_eq!(item["operationId"], "second");
    assert_eq!(item["status"], status);
    assert_eq!(item["wakeGroupId"], "batch");
    assert_eq!(item["reply"], "");
    assert!(item["failure"]["reason"].is_string());
    assert!(item["error"].as_str().is_some_and(|s| !s.is_empty()));
    assert_eq!(host.state.operations["second"]["phase"], status);
    assert_eq!(host.state.agents["child"]["lineage"]["notifyParent"], false);
    assert!(
        inbox::active_blocking_groups(&host.state, "lead")
            .0
            .is_empty()
    );
}

#[test]
fn failed_or_canceled_work_reports_only_the_requested_queued_turn() {
    for outcome in [Outcome::failed("private error"), Outcome::Canceled] {
        let (_dir, shared) = queued_pair();
        on_finished(&shared, "child", &outcome, Some("private reply"));
        reconcile::reconcile_inboxes(&shared);
        let host = shared.borrow();
        assert_notice(&host, "canceled");
        assert!(!host.state.inbox["lead"][0].to_string().contains("private"));
        assert!(!host.state.worker_queues.contains_key("child"));
    }
}

#[test]
fn dispatch_failure_is_reported_even_if_the_previous_turn_was_independent() {
    let (_dir, shared) = queued_pair();
    on_finished(&shared, "child", &Outcome::Completed, Some("private reply"));
    assert_notice(&shared.borrow(), "failed");
}

#[test]
fn report_each_requested_followup_once_without_replaying_the_failed_private_turn() {
    let (_dir, shared) = queued_pair();
    {
        let mut host = shared.borrow_mut();
        host.state.operations.get_mut("private").unwrap()["notifyParent"] = json!(true);
    }
    on_finished(&shared, "child", &Outcome::failed("private failure"), None);
    let mut host = shared.borrow_mut();
    inbox::report_undispatched(&mut host.state, "child", "second");
    let ids: Vec<_> = host.state.inbox["lead"]
        .iter()
        .map(|notice| notice["operationId"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["second", "private"]);
    assert!(
        host.state.inbox["lead"]
            .iter()
            .all(|notice| notice["status"] == "canceled" && notice["reply"] == "")
    );
}

#[tokio::test]
async fn independent_scan_accepts_a_late_queued_turn_without_starting_it_early() {
    let (_dir, shared) = queued_pair();
    let run = tempfile::tempdir().unwrap();
    let pending = {
        let mut host = shared.borrow_mut();
        let lineage = &mut host.state.agents.get_mut("child").unwrap()["lineage"];
        lineage["runDir"] = json!(run.path());
        lineage["isolation"] = json!("isolated-dir");
        host.state.worker_queues.remove("child").unwrap()
    };
    let tasks = tokio::task::LocalSet::new();
    tasks
        .run_until(async {
            on_finished(&shared, "child", &Outcome::Completed, None);
            shared
                .borrow_mut()
                .state
                .worker_queues
                .insert("child".into(), pending);
            delivery_finish::drain_worker_queue(&shared, "child");
            let host = shared.borrow();
            assert_eq!(host.state.operations["second"]["phase"], "queued");
            assert!(host.state.inbox.is_empty());
        })
        .await;
    tasks.await;
    let host = shared.borrow();
    assert_ne!(host.state.agents["child"]["lineage"]["settling"], true);
    assert_notice(&host, "failed");
}

#[test]
fn worker_stop_reports_cancellation_but_parent_cancel_is_silent() {
    for from_parent in [false, true] {
        let (_dir, shared) = queued_pair();
        let mut request = json!({"type":"agent.worker.cancel.request","workerId":"child"});
        if from_parent {
            request["token"] = json!("lead-token");
        }
        handle_sync(&shared, &request).unwrap().unwrap();
        let host = shared.borrow();
        assert_eq!(host.state.operations["second"]["phase"], "canceled");
        if from_parent {
            assert!(host.state.inbox.is_empty());
        } else {
            assert_notice(&host, "canceled");
        }
    }
}

#[tokio::test]
async fn restart_during_an_independent_scan_clears_the_marker_and_reports_queued_failure_once() {
    let (dir, shared) = queued_pair();
    let run = tempfile::tempdir().unwrap();
    std::fs::write(run.path().join("result.txt"), "private").unwrap();
    {
        let mut host = shared.borrow_mut();
        let lineage = &mut host.state.agents.get_mut("child").unwrap()["lineage"];
        lineage["runDir"] = json!(run.path());
        lineage["isolation"] = json!("isolated-dir");
    }
    let tasks = tokio::task::LocalSet::new();
    tasks
        .run_until(async {
            on_finished(&shared, "child", &Outcome::Completed, Some("private reply"));
            assert_eq!(
                shared.borrow().state.agents["child"]["lineage"]["settling"],
                true
            );
        })
        .await;
    drop(tasks);
    drop(shared);
    let mut host = Host::new(dir.path().to_owned(), State::load(dir.path()).unwrap()).unwrap();
    host.orch.active_waiters.insert("lead".into(), 1);
    let reboot = std::rc::Rc::new(std::cell::RefCell::new(host));
    let recovery = tokio::task::LocalSet::new();
    recovery
        .run_until(async {
            reconcile::reconcile_inboxes(&reboot);
        })
        .await;
    recovery.await;
    let host = reboot.borrow();
    assert_ne!(host.state.agents["child"]["lineage"]["settling"], true);
    assert!(!host.orch.settling_workers.contains("child"));
    assert_eq!(
        host.state.agents["child"]["lineage"]["artifacts"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_notice(&host, "failed");
    assert!(host.state.worker_queues.is_empty());
    assert!(!host.state.inbox["lead"][0].to_string().contains("private"));
    drop(host);
    reconcile::reconcile_inboxes(&reboot);
    assert_notice(&reboot.borrow(), "failed");
}
