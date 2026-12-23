use super::*;
use crate::browser::{engine::ValidatedTab, grant::Attachment};
use anyhow::{ensure, Context};
use futures_util::{stream::FuturesUnordered, StreamExt};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    time::{timeout, Duration},
};

pub(crate) fn page_method(method: &str) -> bool {
    matches!(
        method,
        "Page.enable"
            | "Page.setLifecycleEventsEnabled"
            | "Page.createIsolatedWorld"
            | "Page.addScriptToEvaluateOnNewDocument"
            | "Page.removeScriptToEvaluateOnNewDocument"
            | "Page.setInterceptFileChooserDialog"
            | "Page.startScreencast"
            | "Page.stopScreencast"
            | "Page.screencastFrameAck"
            | "Page.stopLoading"
            | "Runtime.enable"
            | "Runtime.disable"
            | "Runtime.addBinding"
            | "Runtime.removeBinding"
            | "Network.enable"
            | "Log.enable"
            | "Emulation.setDeviceMetricsOverride"
            | "Emulation.setFocusEmulationEnabled"
            | "Emulation.clearDeviceMetricsOverride"
    )
}

fn permitted(method: &str, params: &Value) -> bool {
    params.is_object()
        && method != "Page.bringToFront"
        && (page_method(method) || validate_tab_command(method, params).is_ok())
}

pub(super) async fn open(
    engine: Arc<BrowserEngine>,
    session: String,
    validated: ValidatedTab,
) -> anyhow::Result<String> {
    let record = validated.record;
    let window = record.cdp_window_id.context("Chrome window unavailable")?;
    ensure!(
        record.generation != 0
            && engine
                .platform
                .standalone_trusted_input_background_limitation()
                .is_none()
    );
    ensure!(
        std::env::var("T3_CHROME_SESSION").as_deref()
            == Ok(crate::session::public_session_label(&session))
    );
    let mut stream = UnixStream::connect(std::env::var("T3_CHROME_SOCKET")?).await?;
    let conn = validated.conn;
    let requested = timeout(
        Duration::from_secs(2),
        BufReader::new(&mut stream).lines().next_line(),
    )
    .await??
    .context("Missing preview request")?;
    let mut known: std::collections::HashSet<_> = record
        .tabs
        .values()
        .map(|tab| tab.cdp_target_id.clone())
        .collect();
    let target = if known.contains(&requested) {
        requested
    } else {
        let created = conn
            .preview_call(
                None,
                "Target.createTarget",
                json!({"url":"about:blank", "background": true}),
            )
            .await?;
        created["targetId"]
            .as_str()
            .context("Missing Chrome target")?
            .to_owned()
    };
    let id = target.clone();
    tokio::spawn(async move {
        let target_params = json!({"targetId":target});
        let (read, mut write) = stream.into_split();
        let mut attached_session = None;
        let run: anyhow::Result<()> = async {
            let mut events = conn.subscribe();
            let attached = conn.call(None, "Target.attachToTarget", json!({"targetId":target,"flatten":true})).await?;
            let sid = attached["sessionId"].as_str().context("Missing Chrome session")?;
            attached_session = Some(sid.to_owned());
            conn.preview_call(Some(sid), "Emulation.setFocusEmulationEnabled", json!({"enabled":true})).await?;
            let mut lines = BufReader::new(read).lines();
            let mut replies = FuturesUnordered::new();
            let mut check = tokio::time::interval(Duration::from_secs(1));
            let check_window = || async {
                let owner = conn.call(None, "Browser.getWindowForTarget", target_params.clone()).await?;
                ensure!(owner["windowId"].as_i64() == Some(window));
                Ok::<_, anyhow::Error>(())
            };
            let mut popup = false;
            loop {
                let output = tokio::select! {
                    line = lines.next_line(), if replies.len() < 64 => {
                        let Some(line) = line? else { break };
                        ensure!(line.len() <= 8 * 1024 * 1024);
                        let cmd: Value = serde_json::from_str(&line)?;
                        if cmd == json!({"close":true}) {
                            check_window().await?;
                            conn.preview_call(None, "Target.closeTarget", target_params.clone()).await?;
                            attached_session = None;
                            break
                        }
                        let id = cmd["id"].as_u64().context("Missing id")?;
                        let connection = &conn;
                        replies.push(async move {
                            let method = cmd["method"].as_str().context("Missing method")?;
                            let params = &cmd["params"];
                            if !permitted(method, params) {
                                return Ok::<_, anyhow::Error>(json!({"id":id,"error":format!("Unsupported tab command: {method}")}));
                            }
                            check_window().await?;
                            Ok(match connection.preview_call(Some(sid), method, params.clone()).await {
                                Ok(result) => json!({"id":id,"result":result}),
                                Err(error) => json!({"id":id,"error":error.to_string()})
                            })
                        });
                        None
                    }
                    Some(reply) = replies.next(), if !replies.is_empty() => Some(reply?),
                    _ = check.tick() => {
                        check_window().await?;
                        if !popup { None }
                        else {
                            popup = false;
                            let list = conn.call(None,"Target.getTargets",json!({})).await?;
                            let children: Vec<_> = list["targetInfos"].as_array().context("Missing targets")?.iter()
                                .filter(|info| info["type"] == "page" && info["openerId"] == target)
                                .filter_map(|info| info["targetId"].as_str())
                                .filter(|id| known.insert(id.to_string())).collect();
                            Some(json!({"popups":children}))
                        }
                    }
                    event = events.recv() => {
                        let Some(event) = event else { break };
                        if event.session_id.as_deref() != Some(sid) { continue }
                        if event.method == "Inspector.detached" { break }
                        if event.method == "Page.windowOpen" { popup = true; }
                        Some(json!({"method":event.method,"params":event.params}))
                    }
                };
                let Ok(Some(grant)) = engine.existing_profile_grant(&session, record.transport_session.as_deref(), record.pid).await else { break };
                ensure!(grant.generation == record.generation && matches!(grant.attachment, Attachment::Attached));
                if let Some(message) = output {
                    let mut data = serde_json::to_vec(&message)?;
                    data.push(b'\n');
                    timeout(Duration::from_secs(3), write.write_all(&data)).await??;
                }
            }
            Ok(())
        }.await;
        if let Some(sid) = attached_session {
            if conn
                .preview_call(None, "Target.detachFromTarget", json!({"sessionId":sid}))
                .await
                .is_err()
                && run.is_err()
            {
                eprintln!("Could not detach Chrome preview session");
            }
        }
        if run.is_err() {
            eprintln!("Chrome preview stream ended unexpectedly");
        }
    });
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_page_commands() {
        for method in [
            "Target.createTarget",
            "Target.attachToTarget",
            "Target.detachFromTarget",
            "Target.closeTarget",
            "Network.clearBrowserCookies",
            "Browser.getWindowForTarget",
            "Page.bringToFront",
            "T3.openPreview",
        ] {
            assert!(!permitted(method, &json!({})));
        }
        assert!(!permitted(
            "Page.navigate",
            &json!({"url":"file:///etc/hosts"})
        ));
        assert!(permitted(
            "Page.navigate",
            &json!({"url":"https://example.com/"})
        ));
        assert!(permitted("Page.startScreencast", &json!({})));
        assert!(permitted("Input.dispatchKeyEvent", &json!({})));
    }
}
