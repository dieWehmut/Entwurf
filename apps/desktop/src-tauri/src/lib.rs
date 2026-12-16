mod bridge;
mod companion;
#[cfg(windows)]
mod tray;
#[cfg(windows)]
mod tray_actions;
use entwurf_core::{
    ingest::IngestOptions,
    workspace::{NodeEdit, Workspace, WorkspaceSnapshot},
    StyleSpec,
};
use std::{path::PathBuf, sync::Mutex};
use tauri::Manager;
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

type AppState = Mutex<Option<Workspace>>;
type CapabilityState = Mutex<entwurf_core::diagnostics::DiagnosticCapabilities>;
fn state_call_sync(
    app: &tauri::AppHandle,
    action: impl FnOnce(&mut Option<Workspace>) -> Result<WorkspaceSnapshot, String>,
) -> Result<WorkspaceSnapshot, String> {
    let state = app.state::<AppState>();
    let mut state = state.lock().map_err(|e| e.to_string())?;
    action(&mut state)
}
async fn state_call(
    app: tauri::AppHandle,
    action: impl FnOnce(&mut Option<Workspace>) -> Result<WorkspaceSnapshot, String> + Send + 'static,
) -> Result<WorkspaceSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || state_call_sync(&app, action))
        .await
        .map_err(|e| e.to_string())?
}
async fn workspace_call(
    app: tauri::AppHandle,
    action: impl FnOnce(&mut Workspace) -> entwurf_core::Result<WorkspaceSnapshot> + Send + 'static,
) -> Result<WorkspaceSnapshot, String> {
    state_call(app, move |state| {
        action(state.as_mut().ok_or("no project is open")?).map_err(|e| e.to_string())
    })
    .await
}
fn tesseract_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        if let Some(root) = std::env::var_os("ProgramFiles") {
            let path = PathBuf::from(root).join("Tesseract-OCR");
            if path.join("tesseract.exe").is_file() {
                return Some(path);
            }
        }
        if let Some(root) = std::env::var_os("LOCALAPPDATA") {
            let path = PathBuf::from(root).join("Entwurf").join("tesseract");
            if path.join("tesseract.exe").is_file() {
                return Some(path);
            }
        }
    }
    None
}
fn ocr_command() -> std::process::Command {
    let mut c = std::process::Command::new(
        tesseract_dir()
            .map(|p| p.join("tesseract.exe"))
            .unwrap_or_else(|| "tesseract".into()),
    );
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x08000000);
    }
    c
}
#[tauri::command]
async fn bootstrap(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let mut value=tauri::async_runtime::spawn_blocking(|| {
        let available=ocr_command().arg("--version").output().is_ok_and(|o|o.status.success());
        let languages=ocr_command().arg("--list-langs").output().ok().filter(|o|o.status.success()).map(|o|String::from_utf8_lossy(&o.stdout).lines().filter(|l|!l.starts_with("List of")).map(str::to_owned).collect::<Vec<_>>()).unwrap_or_default();
        serde_json::json!({"version":entwurf_core::VERSION,"platform":std::env::consts::OS,"tesseract_available":available,"ocr_languages":languages,"automation_enabled":false})
    }).await.map_err(|e|e.to_string())?;
    let probe = bridge::probe(
        app.path()
            .resource_dir()
            .map_err(|e| e.to_string())?
            .join("resources/gpt-bridge/Entwurf.Bridge.exe"),
    )
    .await;
    value["bridge_status"] = probe.status.into();
    value["bridge_detail"] = probe.detail.into();
    let capabilities = entwurf_core::diagnostics::DiagnosticCapabilities {
        pdfium_available: app
            .path()
            .resource_dir()
            .map_err(|e| e.to_string())?
            .join("resources/pdfium/pdfium.dll")
            .is_file(),
        tesseract_available: value["tesseract_available"].as_bool().unwrap_or(false),
        bridge_available: probe.status == "ready_manual",
        chatgpt_detected: probe
            .capabilities
            .as_ref()
            .and_then(|c| c.get("app_found"))
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false),
        automation_enabled: false,
    };
    *app.state::<CapabilityState>()
        .lock()
        .map_err(|e| e.to_string())? = capabilities;
    value["bridge"] = serde_json::to_value(probe).map_err(|e| e.to_string())?;
    Ok(value)
}

fn last_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("last-workspace.json"))
}
fn remember(app: &tauri::AppHandle, root: &str) -> Result<(), String> {
    let path = last_root(app)?;
    std::fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    entwurf_core::storage::write_atomic(
        &path,
        &serde_json::to_vec(root).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())
}
#[tauri::command]
async fn open_workspace(
    app: tauri::AppHandle,
    root: Option<String>,
    name: String,
) -> Result<WorkspaceSnapshot, String> {
    let app2 = app.clone();
    state_call(app, move |state| {
        let root = match root.filter(|s| !s.trim().is_empty()) {
            Some(r) => PathBuf::from(r),
            None => {
                let last = last_root(&app2)?;
                if last.exists() {
                    PathBuf::from(
                        serde_json::from_slice::<String>(
                            &std::fs::read(last).map_err(|e| e.to_string())?,
                        )
                        .map_err(|e| e.to_string())?,
                    )
                } else {
                    app2.path()
                        .app_data_dir()
                        .map_err(|e| e.to_string())?
                        .join("workspace")
                }
            }
        };
        let paths = entwurf_core::storage::ProjectPaths::new(&root);
        let ws = if paths.database_file().exists() || paths.project_file().exists() {
            Workspace::open(root)
        } else {
            Workspace::create(root, &name)
        }
        .map_err(|e| e.to_string())?;
        let snapshot = ws.snapshot(None).map_err(|e| e.to_string())?;
        remember(&app2, &snapshot.root)?;
        *state = Some(ws);
        Ok(snapshot)
    })
    .await
}
#[tauri::command]
async fn ensure_note_project(app: tauri::AppHandle) -> Result<WorkspaceSnapshot, String> {
    let owner = app.clone();
    state_call(app, move |state| {
        if let Some(workspace) = state.as_mut() {
            return workspace.snapshot(None).map_err(|error| error.to_string());
        }
        let root = owner
            .path()
            .app_local_data_dir()
            .map_err(|error| error.to_string())?
            .join("QuickNotes");
        let paths = entwurf_core::storage::ProjectPaths::new(&root);
        let workspace = if paths.database_file().exists() || paths.project_file().exists() {
            Workspace::open(&root)
        } else {
            Workspace::create(&root, "快速笔记")
        }
        .map_err(|error| error.to_string())?;
        let snapshot = workspace
            .snapshot(None)
            .map_err(|error| error.to_string())?;
        remember(&owner, &snapshot.root)?;
        *state = Some(workspace);
        Ok(snapshot)
    })
    .await
}

#[tauri::command]
async fn import_note_text(
    app: tauri::AppHandle,
    task_id: String,
    text: String,
) -> Result<WorkspaceSnapshot, String> {
    if text.trim().is_empty() || text.len() > 128 * 1024 || text.contains('\0') {
        return Err("笔记正文须为非空文本，且不超过 128 KiB。".into());
    }
    let options = ingestion_options(&app)?;
    state_call(app, move |state| {
        let workspace = state.as_mut().ok_or("no project is open")?;
        // A TempDir guard also removes the input on write/ingest errors. The
        // workspace owns its own content-addressed copy after ingestion.
        let temporary = tempfile::tempdir().map_err(|error| error.to_string())?;
        let source = temporary.path().join("笔记内容.md");
        std::fs::write(&source, text.as_bytes()).map_err(|error| error.to_string())?;
        workspace
            .import_sources(&task_id, &[source], &options)
            .map_err(|error| error.to_string())
    })
    .await
}

#[tauri::command]
async fn create_project(
    app: tauri::AppHandle,
    root: String,
    name: String,
) -> Result<WorkspaceSnapshot, String> {
    let app2 = app.clone();
    state_call(app, move |state| {
        let ws = Workspace::create(root, &name).map_err(|e| e.to_string())?;
        let snapshot = ws.snapshot(None).map_err(|e| e.to_string())?;
        remember(&app2, &snapshot.root)?;
        *state = Some(ws);
        Ok(snapshot)
    })
    .await
}
#[tauri::command]
async fn load_existing_project(
    app: tauri::AppHandle,
    root: String,
) -> Result<WorkspaceSnapshot, String> {
    let app2 = app.clone();
    state_call(app, move |state| {
        let ws = Workspace::open(root).map_err(|e| e.to_string())?;
        let snapshot = ws.snapshot(None).map_err(|e| e.to_string())?;
        remember(&app2, &snapshot.root)?;
        *state = Some(ws);
        Ok(snapshot)
    })
    .await
}
#[tauri::command]
async fn workspace_snapshot(
    app: tauri::AppHandle,
    task_id: Option<String>,
) -> Result<WorkspaceSnapshot, String> {
    let app2 = app.clone();
    state_call(app, move |state| {
        if state.is_none() && task_id.is_none() {
            let path = last_root(&app2)?;
            if !path.is_file() {
                return Err("no saved project; create or open a project".into());
            }
            let root: String =
                serde_json::from_slice(&std::fs::read(&path).map_err(|e| e.to_string())?)
                    .map_err(|e| format!("cannot read last workspace: {e}"))?;
            *state = Some(
                Workspace::open(root).map_err(|e| format!("cannot restore last workspace: {e}"))?,
            );
        }
        state
            .as_mut()
            .ok_or("no project is open")?
            .select_task(task_id.as_deref())
            .map_err(|e| e.to_string())
    })
    .await
}
#[tauri::command]
async fn create_task(
    app: tauri::AppHandle,
    title: String,
    chapter: Option<String>,
) -> Result<WorkspaceSnapshot, String> {
    workspace_call(app, move |ws| ws.create_task(&title, chapter)).await
}
fn ingestion_options(app: &tauri::AppHandle) -> Result<IngestOptions, String> {
    Ok(IngestOptions {
        pdfium_dir: Some(
            app.path()
                .resource_dir()
                .map_err(|e| e.to_string())?
                .join("resources/pdfium"),
        ),
        binary_dir: tesseract_dir(),
        ..IngestOptions::standard()
    })
}
#[tauri::command]
async fn discard_uploads(paths: Vec<String>) -> Result<(), String> {
    // Native choosers hand out real filesystem paths; nothing is staged to discard.
    drop(paths);
    Ok(())
}
#[tauri::command]
async fn import_sources(
    app: tauri::AppHandle,
    task_id: String,
    paths: Vec<String>,
) -> Result<WorkspaceSnapshot, String> {
    let options = ingestion_options(&app)?;
    workspace_call(app, move |ws| {
        ws.import_sources(
            &task_id,
            &paths.into_iter().map(PathBuf::from).collect::<Vec<_>>(),
            &options,
        )
    })
    .await
}
#[tauri::command]
async fn reimport_source(
    app: tauri::AppHandle,
    task_id: String,
    base_version_id: String,
    source_id: String,
) -> Result<WorkspaceSnapshot, String> {
    let options = ingestion_options(&app)?;
    workspace_call(app, move |ws| {
        ws.reimport_source(&task_id, &base_version_id, &source_id, &options)
    })
    .await
}
#[tauri::command]
async fn update_nodes(
    app: tauri::AppHandle,
    task_id: String,
    base_version_id: String,
    edits: Vec<NodeEdit>,
    node_order: Option<Vec<String>>,
) -> Result<WorkspaceSnapshot, String> {
    workspace_call(app, move |ws| {
        ws.update_nodes(&task_id, &base_version_id, edits, node_order)
    })
    .await
}
#[tauri::command]
async fn rollback_version(
    app: tauri::AppHandle,
    task_id: String,
    version_id: String,
) -> Result<WorkspaceSnapshot, String> {
    workspace_call(app, move |ws| ws.rollback_version(&task_id, &version_id)).await
}
#[tauri::command]
async fn revert_correction(
    app: tauri::AppHandle,
    task_id: String,
    base_version_id: String,
    correction_id: String,
) -> Result<WorkspaceSnapshot, String> {
    workspace_call(app, move |ws| {
        ws.revert_correction(&task_id, &base_version_id, &correction_id)
    })
    .await
}
#[tauri::command]
async fn resolve_review(
    app: tauri::AppHandle,
    task_id: String,
    base_version_id: String,
    item_id: String,
    note: String,
) -> Result<WorkspaceSnapshot, String> {
    workspace_call(app, move |ws| {
        ws.resolve_review(&task_id, &base_version_id, &item_id, &note)
    })
    .await
}
#[tauri::command]
async fn import_style_images(
    app: tauri::AppHandle,
    paths: Vec<String>,
) -> Result<WorkspaceSnapshot, String> {
    workspace_call(app, move |ws| {
        ws.import_style_images(&paths.into_iter().map(PathBuf::from).collect::<Vec<_>>())
    })
    .await
}
#[tauri::command]
async fn save_settings(
    app: tauri::AppHandle,
    ocr_languages: String,
) -> Result<WorkspaceSnapshot, String> {
    workspace_call(app, move |ws| ws.save_settings(&ocr_languages)).await
}
#[tauri::command]
async fn save_style(app: tauri::AppHandle, style: StyleSpec) -> Result<WorkspaceSnapshot, String> {
    workspace_call(app, move |ws| ws.save_style(style)).await
}
#[tauri::command]
async fn prepare_handoff(
    app: tauri::AppHandle,
    task_id: String,
) -> Result<WorkspaceSnapshot, String> {
    workspace_call(app, move |ws| ws.prepare_handoff(&task_id)).await
}
#[tauri::command]
async fn import_result(
    app: tauri::AppHandle,
    task_id: String,
    json: String,
) -> Result<WorkspaceSnapshot, String> {
    workspace_call(app, move |ws| ws.import_result(&task_id, &json)).await
}
#[tauri::command]
async fn import_ir(
    app: tauri::AppHandle,
    task_id: String,
    base_version_id: Option<String>,
    json: String,
) -> Result<WorkspaceSnapshot, String> {
    workspace_call(app, move |ws| {
        ws.import_ir(&task_id, base_version_id.as_deref(), &json)
    })
    .await
}
#[tauri::command]
async fn undo_visual_repair(
    app: tauri::AppHandle,
    task_id: String,
    base_version_id: String,
    repair_id: String,
) -> Result<WorkspaceSnapshot, String> {
    workspace_call(app, move |ws| {
        ws.undo_visual_repair(&task_id, &base_version_id, &repair_id)
    })
    .await
}
fn pdf_name(header: Option<&str>) -> String {
    // Accept a basename only. The save dialog, never a webview path, supplies
    // the destination. The header is URI encoded to preserve non-ASCII titles.
    let fallback = "学习资料.pdf";
    header
        .filter(|s| s.len() <= 1024)
        .and_then(|s| tauri::Url::parse(&format!("https://localhost/?name={s}")).ok())
        .and_then(|u| u.query_pairs().next().map(|(_, value)| value.into_owned()))
        .filter(|s| s.to_ascii_lowercase().ends_with(".pdf") && s.len() > 4)
        .filter(|s| {
            !s.chars()
                .any(|c| c.is_control() || "<>:\"/\\|?*".contains(c))
        })
        .filter(|s| {
            let stem = s.split('.').next().unwrap_or_default().to_ascii_uppercase();
            let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
                || ["COM", "LPT"].iter().any(|prefix| {
                    stem.strip_prefix(prefix).is_some_and(|tail| {
                        tail.len() == 1 && matches!(tail.as_bytes()[0], b'1'..=b'9')
                    })
                });
            s.len() <= 255 && !reserved
        })
        .unwrap_or_else(|| fallback.to_owned())
}

#[tauri::command]
async fn save_study_pdf(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<Option<String>, String> {
    companion::native_origin(&window)?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("未收到 PDF 文件。".into());
    };
    if bytes.len() > 256 * 1024 * 1024
        || !bytes.starts_with(b"%PDF-")
        || !bytes.trim_ascii_end().ends_with(b"%%EOF")
    {
        return Err("PDF 文件无效或过大，请检查原图并分册导出。".into());
    }
    let filename = pdf_name(
        request
            .headers()
            .get("x-entwurf-name")
            .and_then(|h| h.to_str().ok()),
    );
    let path = tauri::async_runtime::spawn_blocking(move || {
        let Some(file) = app
            .dialog()
            .file()
            .add_filter("PDF", &["pdf"])
            .set_file_name(filename)
            .blocking_save_file()
        else {
            return Ok(None);
        };
        file.into_path().map(Some).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    let Some(path) = path else {
        return Ok(None);
    };
    if !path
        .extension()
        .is_some_and(|v| v.eq_ignore_ascii_case("pdf"))
    {
        return Err("请使用 .pdf 文件名保存。".into());
    }
    tokio::task::block_in_place(|| entwurf_core::storage::write_atomic(&path, bytes))
        .map_err(|e| e.to_string())?;
    Ok(Some(path.display().to_string()))
}

#[cfg(test)]
mod study_export_tests {
    use super::pdf_name;
    #[test]
    fn proposed_pdf_name_never_selects_a_directory() {
        assert_eq!(pdf_name(Some("%E5%9C%86%20A.pdf")), "圆 A.pdf");
        for invalid in [
            None,
            Some("..%5Cx.pdf"),
            Some("C%3A%2Fa.pdf"),
            Some("test.exe"),
            Some("bad%00.pdf"),
        ] {
            assert_eq!(pdf_name(invalid), "学习资料.pdf");
        }
    }
}

#[tauri::command]
async fn export_diagnostics(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let picker = app.clone();
    let chosen = tauri::async_runtime::spawn_blocking(move || {
        picker
            .dialog()
            .file()
            .add_filter("Diagnostics JSON", &["json"])
            .set_file_name("entwurf-diagnostics.json")
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;
    let Some(chosen) = chosen else {
        return Ok(None);
    };
    let path = chosen.into_path().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let capabilities = *app
            .state::<CapabilityState>()
            .lock()
            .map_err(|e| e.to_string())?;
        let state = app.state::<AppState>();
        let state = state.lock().map_err(|e| e.to_string())?;
        let snapshot = state
            .as_ref()
            .map(|ws| ws.snapshot(None))
            .transpose()
            .map_err(|e| e.to_string())?;
        let report =
            entwurf_core::diagnostics::build_redacted_diagnostics(snapshot.as_ref(), capabilities);
        let bytes = serde_json::to_vec_pretty(&report).map_err(|e| e.to_string())?;
        entwurf_core::storage::write_atomic(&path, &bytes).map_err(|e| e.to_string())?;
        Ok(Some(path.display().to_string()))
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn validate_current(
    app: tauri::AppHandle,
    task_id: String,
) -> Result<WorkspaceSnapshot, String> {
    workspace_call(app, move |ws| ws.preview_current(&task_id)).await
}
#[tauri::command]
async fn preview_current(
    app: tauri::AppHandle,
    task_id: String,
) -> Result<WorkspaceSnapshot, String> {
    workspace_call(app, move |ws| ws.preview_current(&task_id)).await
}
#[tauri::command]
async fn export_current(
    app: tauri::AppHandle,
    task_id: String,
    output_dir: Option<String>,
) -> Result<WorkspaceSnapshot, String> {
    workspace_call(app, move |ws| {
        ws.export_current(&task_id, output_dir.map(PathBuf::from))
    })
    .await
}
#[tauri::command]
async fn choose_directory(app: tauri::AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .blocking_pick_folder()
            .map(|p| {
                p.into_path()
                    .map(|p| p.display().to_string())
                    .map_err(|e| e.to_string())
            })
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn choose_sources(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .add_filter(
                "Sources",
                &[
                    "pdf", "md", "markdown", "tex", "latex", "png", "jpg", "jpeg", "bmp", "tif",
                    "tiff", "webp",
                ],
            )
            .blocking_pick_files()
            .unwrap_or_default()
            .into_iter()
            .map(|p| {
                p.into_path()
                    .map(|p| p.display().to_string())
                    .map_err(|e| e.to_string())
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn choose_result_file(app: tauri::AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(p) = app
            .dialog()
            .file()
            .add_filter("ResultEnvelope JSON", &["json"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = p.into_path().map_err(|e| e.to_string())?;
        if std::fs::metadata(&path).map_err(|e| e.to_string())?.len() > 16 * 1024 * 1024 {
            return Err("Result file exceeds 16 MiB".into());
        }
        std::fs::read_to_string(path)
            .map(Some)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn choose_ir_file(app: tauri::AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Read;
        let Some(chosen) = app
            .dialog()
            .file()
            .add_filter("Knowledge IR JSON", &["json"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = chosen.into_path().map_err(|e| e.to_string())?;
        let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
        let mut text = String::new();
        file.take(16 * 1024 * 1024 + 1)
            .read_to_string(&mut text)
            .map_err(|e| e.to_string())?;
        if text.len() > 16 * 1024 * 1024 {
            return Err("Knowledge IR exceeds 16 MiB".into());
        }
        Ok(Some(text))
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn copy_prompt(app: tauri::AppHandle, task_id: String) -> Result<(), String> {
    let app2 = app.clone();
    workspace_call(app, move |ws| {
        let snapshot = ws.snapshot(Some(&task_id))?;
        let text = snapshot
            .handoff
            .as_ref()
            .ok_or_else(|| {
                entwurf_core::EntwurfError::InvalidInput("prepare a prompt first".into())
            })?
            .markdown
            .clone();
        app2.clipboard()
            .write_text(text)
            .map_err(|e| entwurf_core::EntwurfError::InvalidInput(e.to_string()))?;
        Ok(snapshot)
    })
    .await
    .map(|_| ())
}
#[tauri::command]
async fn open_export(
    app: tauri::AppHandle,
    task_id: String,
    kind: String,
    index: Option<usize>,
) -> Result<(), String> {
    let app2 = app.clone();
    workspace_call(app, move |ws| {
        let path = ws.artifact_path(&task_id, &kind, index.unwrap_or(0))?;
        app2.opener()
            .open_path(path.to_string_lossy(), None::<&str>)
            .map_err(|e| entwurf_core::EntwurfError::InvalidInput(e.to_string()))?;
        ws.snapshot(Some(&task_id))
    })
    .await
    .map(|_| ())
}
const MAX_IMAGE_BYTES: usize = 32 * 1024 * 1024;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ImageMetadata {
    task_id: String,
    base_version_id: String,
    run_id: String,
    prompt_sha256: String,
    expected_sha256: String,
    mime_type: String,
}

fn valid_image_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn image_metadata(header: &str) -> Result<ImageMetadata, String> {
    const INVALID: &str = "图片的任务、版本、校验值或格式无效。";
    if header.len() > 1024 || !header.starts_with('{') {
        return Err(INVALID.into());
    }
    let data: ImageMetadata = serde_json::from_str(header).map_err(|_| INVALID)?;
    let valid_hash = |hash: &str| {
        hash.len() == 64
            && hash
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    };
    if !valid_image_id(&data.task_id)
        || !valid_image_id(&data.base_version_id)
        || !valid_image_id(&data.run_id)
        || !valid_hash(&data.prompt_sha256)
        || !valid_hash(&data.expected_sha256)
        || !matches!(
            data.mime_type.as_str(),
            "image/png" | "image/jpeg" | "image/webp"
        )
    {
        return Err(INVALID.into());
    }
    Ok(data)
}

#[tauri::command]
async fn import_generated_image(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<WorkspaceSnapshot, String> {
    companion::native_origin(&window)?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("未收到图片二进制数据。".into());
    };
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
        return Err("图片不能为空，也不能超过 32 MiB。".into());
    }
    let headers = request.headers().get_all("x-entwurf-image");
    let mut values = headers.iter();
    let header = values.next().and_then(|value| value.to_str().ok());
    let (Some(header), None) = (header, values.next()) else {
        return Err("未收到唯一的图片信息。".into());
    };
    let data = image_metadata(header)?;
    tokio::task::block_in_place(|| {
        state_call_sync(&app, |state| {
            state
                .as_mut()
                .ok_or("no project is open")?
                .import_generated_image(
                    &data.task_id,
                    &data.base_version_id,
                    &data.run_id,
                    &data.prompt_sha256,
                    bytes,
                    &data.expected_sha256,
                    &data.mime_type,
                )
                .map_err(|e| e.to_string())
        })
    })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ImageLookup {
    task_id: String,
    image_id: String,
}

fn image_lookup(body: &serde_json::Value) -> Result<ImageLookup, String> {
    const INVALID: &str = "图片标识无效。";
    if !body.is_object() {
        return Err(INVALID.into());
    }
    let lookup: ImageLookup = serde::Deserialize::deserialize(body).map_err(|_| INVALID)?;
    if !valid_image_id(&lookup.task_id) || !valid_image_id(&lookup.image_id) {
        return Err(INVALID.into());
    }
    Ok(lookup)
}

// Core already validated this project-owned, content-addressed path. Bound the
// second read and check its digest in case the file changed between reads.
fn read_retained_image(path: &std::path::Path) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let info = file.metadata().map_err(|e| e.to_string())?;
    if !info.is_file() || !(1..=MAX_IMAGE_BYTES as u64).contains(&info.len()) {
        return Err("图片不能为空，也不能超过 32 MiB。".into());
    }
    let mut bytes = Vec::with_capacity(info.len() as usize);
    file.take(info.len() + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 != info.len()
        || path.file_name().and_then(|name| name.to_str())
            != Some(entwurf_core::ingest::hash_bytes(&bytes).as_str())
    {
        return Err("已保存图片发生变化，校验未通过。".into());
    }
    Ok(bytes)
}

#[tauri::command]
async fn generated_image_bytes(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, String> {
    companion::native_origin(&window)?;
    let tauri::ipc::InvokeBody::Json(body) = request.body() else {
        return Err("图片标识无效。".into());
    };
    let lookup = image_lookup(body)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let state = state.lock().map_err(|e| e.to_string())?;
        let path = state
            .as_ref()
            .ok_or("no project is open")?
            .generated_image_path(&lookup.task_id, &lookup.image_id)
            .map_err(|e| e.to_string())?;
        read_retained_image(&path).map(tauri::ipc::Response::new)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod native_asset_tests {
    use super::{image_lookup, image_metadata, read_retained_image, MAX_IMAGE_BYTES};
    use serde_json::json;

    #[test]
    fn import_metadata_allows_only_the_declared_fields_and_values() {
        let valid = json!({
            "taskId": "t-1", "baseVersionId": "v_2", "runId": format!("web-manual-{}", "a".repeat(64)),
            "promptSha256": "0".repeat(64), "expectedSha256": "f".repeat(64), "mimeType": "image/png"
        });
        assert!(image_metadata(&valid.to_string()).is_ok());
        for (key, value) in [
            ("taskId", "../other"),
            ("runId", "invalid\nheader"),
            ("promptSha256", "x"),
            ("mimeType", "image/svg+xml"),
            ("path", "/ignored"),
        ] {
            let mut invalid = valid.clone();
            invalid[key] = json!(value);
            assert!(image_metadata(&invalid.to_string()).is_err());
        }
        assert!(image_metadata(&format!("{valid}{}", " ".repeat(1024))).is_err());
    }

    #[test]
    fn lookup_accepts_only_the_two_ids() {
        assert!(image_lookup(&json!({"taskId":"t","imageId":"i"})).is_ok());
        for invalid in [
            json!(["t", "i"]),
            json!({"taskId":"t","imageId":"i","path":"elsewhere"}),
            json!({"taskId":"t","imageId":"../i"}),
            json!({"taskId":"t","imageId":"x".repeat(129)}),
        ] {
            assert!(image_lookup(&invalid).is_err());
        }
    }

    #[test]
    fn bounded_read_rechecks_the_content_after_core_validation() {
        let temp = tempfile::tempdir().unwrap();
        let data = b"original";
        let path = temp.path().join(entwurf_core::ingest::hash_bytes(data));
        std::fs::write(&path, data).unwrap();
        assert_eq!(read_retained_image(&path).unwrap(), data);
        std::fs::write(&path, b"changed!").unwrap();
        assert!(read_retained_image(&path).is_err());
        std::fs::File::create(&path)
            .unwrap()
            .set_len(MAX_IMAGE_BYTES as u64 + 1)
            .unwrap();
        assert!(read_retained_image(&path).is_err());
    }
}

#[tauri::command]
async fn automation_access(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<serde_json::Value, String> {
    companion::access(&app, &companion::native_origin(&window)?).await
}

#[tauri::command]
async fn open_automation_setup(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    companion::access(&app, &companion::native_origin(&window)?).await?;
    app.opener()
        .open_url("http://127.0.0.1:48123/pair.html", None::<&str>)
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn open_phone_pairing(app: tauri::AppHandle) -> Result<(), String> {
    app.opener()
        .open_url("http://127.0.0.1:48124/pairing", None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn open_chatgpt_images(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    companion::native_origin(&window)?;
    app.opener()
        .open_url("https://chatgpt.com/images", None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn open_chatgpt() -> Result<(), String> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(||{use std::os::windows::process::CommandExt;let output=std::process::Command::new("powershell.exe").args(["-NoProfile","-NonInteractive","-Command","[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); $apps=@(Get-StartApps | Where-Object { ($_.Name -eq 'ChatGPT') -and ($_.AppID -match '^(OpenAI[.]ChatGPT(-Desktop)?|OpenAI[.]Codex)_2p2nqsd0c76g0!') }); if($apps.Count -ne 1){exit 3}; $apps[0].AppID"]).creation_flags(0x08000000).output().map_err(|e|e.to_string())?;let id=String::from_utf8_lossy(&output.stdout).trim().to_owned();if !output.status.success()||id.is_empty(){return Err("ChatGPT desktop app was not uniquely found. Open it manually from Windows Start.".into());}std::process::Command::new("explorer.exe").arg(format!("shell:AppsFolder\\{id}")).spawn().map_err(|e|e.to_string())?;Ok(())}).await.map_err(|e|e.to_string())?
    }
    #[cfg(not(windows))]
    {
        Err("ChatGPT desktop launch is available on Windows. Open ChatGPT manually.".into())
    }
}
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(AppState::new(None))
        .manage(CapabilityState::default())
        .manage(companion::CompanionState::default())
        .setup(|app| {
            #[cfg(windows)]
            if let Err(error) = tray::install(app) {
                eprintln!("Entwurf tray unavailable: {error}");
            }
            let app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                // Make the local WebUI and saved Pages pairing available as soon
                // as the desktop opens, including before any project is selected.
                // Explicit access retries startup and reports any connection error.
                let _ = companion::start(&app).await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            bootstrap,
            open_workspace,
            ensure_note_project,
            import_note_text,
            create_project,
            load_existing_project,
            workspace_snapshot,
            create_task,
            discard_uploads,
            import_sources,
            reimport_source,
            update_nodes,
            rollback_version,
            revert_correction,
            resolve_review,
            save_style,
            import_style_images,
            save_settings,
            prepare_handoff,
            import_result,
            import_ir,
            validate_current,
            undo_visual_repair,
            save_study_pdf,
            export_diagnostics,
            preview_current,
            export_current,
            choose_directory,
            choose_sources,
            choose_result_file,
            choose_ir_file,
            copy_prompt,
            open_export,
            import_generated_image,
            generated_image_bytes,
            automation_access,
            open_automation_setup,
            open_phone_pairing,
            open_chatgpt_images,
            open_chatgpt
        ])
        .run(tauri::generate_context!())
        .expect("error while running Entwurf");
}
