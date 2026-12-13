//! Only locally discovered folders and freshly reserved UUIDs can become paths.
use axum::http::StatusCode;
use entwurf_core::{
    project::{Project, Task},
    storage::{self, ProjectPaths},
    workspace::Workspace,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
};
use uuid::Uuid;

type Result<T> = std::result::Result<T, StatusCode>;

const MAX_IMAGE_BYTES: u64 = 32 * 1024 * 1024;

pub struct Projects {
    root: PathBuf,
    // An opaque handle identifies a specific folder *and* native project,
    // including when a user has two copies with the same native ID.
    folders: HashMap<String, PathBuf>,
}

fn checked_metadata(path: &Path) -> io::Result<fs::Metadata> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir() && !meta.is_file() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.is_file() && meta.nlink() != 1 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || (meta.is_file()
                && winapi_util::file::information(fs::File::open(path)?)?.number_of_links() != 1)
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
    }
    Ok(meta)
}

fn check_dir(path: &Path) -> io::Result<()> {
    if !checked_metadata(path)?.is_dir() || fs::canonicalize(path)? != path {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

// Opening a workspace can repair SQLite, its sidecars and nested immutable IR
// files. Check the entire tree before the core does any reads or writes.
fn check_tree(path: &Path) -> io::Result<()> {
    check_dir(path)?;
    let mut pending = vec![path.to_owned()];
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(dir)? {
            let child = entry?.path();
            if checked_metadata(&child)?.is_dir() {
                pending.push(child);
            }
        }
    }
    Ok(())
}

fn handle(folder: &Path, project: &Project) -> String {
    let digest = Sha256::new()
        .chain_update(folder.file_name().unwrap().as_encoded_bytes())
        .chain_update([0])
        .chain_update(project.id.as_bytes());
    format!("{:x}", digest.finalize())
}

fn summary(folder: &Path, project: &Project) -> Value {
    json!({
        "key": handle(folder, project),
        "folder": folder.file_name().unwrap().to_string_lossy(),
        "id": project.id, "name": project.name,
        "taskCount": project.tasks.len(), "updatedAt": project.updated_at
    })
}

fn task_summary(task: &Task, project: &Project) -> Value {
    let mut value = json!({
        "id": task.id, "title": task.title, "chapter": task.chapter,
        "state": task.state, "versionCount": task.versions.len(),
        "updatedAt": task.updated_at
    });
    // Only content identity is public; stored paths never leave the desktop.
    if let Some(image) = project
        .generated_images
        .as_deref()
        .unwrap_or_default()
        .iter()
        .rev()
        .find(|image| image.task_id == task.id)
    {
        value["image"] = json!({
            "sha256": image.sha256, "mimeType": image.mime_type,
            "width": image.width, "height": image.height
        });
    }
    value
}

fn detail(folder: &Path, project: &Project) -> Value {
    let mut value = summary(folder, project);
    value["tasks"] = Value::Array(
        project
            .tasks
            .iter()
            .map(|task| task_summary(task, project))
            .collect(),
    );
    value
}

fn mime_matches_bytes(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]),
        "image/jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "image/webp" => bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        _ => false,
    }
}

fn label(text: &str) -> Result<&str> {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 120 || text.chars().any(char::is_control) {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok(trimmed)
}

impl Projects {
    pub fn new(root: PathBuf) -> io::Result<Self> {
        fs::create_dir_all(&root)?;
        if !checked_metadata(&root)?.is_dir() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let root = fs::canonicalize(root)?;
        Ok(Self {
            root,
            folders: HashMap::new(),
        })
    }

    pub fn list(&mut self) -> Result<Value> {
        check_dir(&self.root).map_err(|_| StatusCode::FORBIDDEN)?;
        let mut folders = HashMap::new();
        let mut items = Vec::new();
        for entry in fs::read_dir(&self.root).map_err(|_| StatusCode::CONFLICT)? {
            let folder = entry.map_err(|_| StatusCode::CONFLICT)?.path();
            let paths = ProjectPaths::new(&folder);
            if check_dir(&folder).is_err()
                || !checked_metadata(&paths.project_file()).is_ok_and(|m| m.is_file())
                || check_tree(&folder).is_err()
            {
                continue;
            }
            let Ok(Some(project)) = storage::read_project_mirror(&paths) else {
                continue;
            };
            items.push(summary(&folder, &project));
            folders.insert(handle(&folder, &project), folder);
        }
        self.folders = folders;
        items.sort_by(|a, b| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()));
        Ok(json!({ "projects": items }))
    }

    pub fn create(&mut self, name: &str) -> Result<Value> {
        let name = label(name)?;
        if matches!(name, "." | "..") || name.contains(['/', '\\', ':']) {
            return Err(StatusCode::BAD_REQUEST);
        }
        check_dir(&self.root).map_err(|_| StatusCode::FORBIDDEN)?;
        let folder = self.root.join(format!("entwurf-{}", Uuid::new_v4()));
        fs::create_dir(&folder).map_err(|_| StatusCode::CONFLICT)?;
        check_dir(&folder).map_err(|_| StatusCode::FORBIDDEN)?;
        let ws = Workspace::create(&folder, name).map_err(|_| StatusCode::CONFLICT)?;
        let response = detail(&folder, ws.project());
        self.folders.insert(handle(&folder, ws.project()), folder);
        Ok(response)
    }

    fn open(&self, key: &str) -> Result<Workspace> {
        let folder = self.folders.get(key).ok_or(StatusCode::NOT_FOUND)?;
        check_dir(&self.root).map_err(|_| StatusCode::FORBIDDEN)?;
        check_tree(folder).map_err(|_| StatusCode::FORBIDDEN)?;
        let ws = Workspace::open(folder).map_err(|_| StatusCode::CONFLICT)?;
        if key != handle(folder, ws.project()) {
            return Err(StatusCode::CONFLICT);
        }
        Ok(ws)
    }

    pub fn project(&self, key: &str) -> Result<Value> {
        let ws = self.open(key)?;
        Ok(detail(ws.root(), ws.project()))
    }

    pub fn create_task(&self, key: &str, title: &str, chapter: Option<&str>) -> Result<Value> {
        let title = label(title)?;
        let chapter = chapter
            .filter(|s| !s.trim().is_empty())
            .map(label)
            .transpose()?
            .map(str::to_owned);
        let mut ws = self.open(key)?;
        let snapshot = ws
            .create_task(title, chapter)
            .map_err(|_| StatusCode::CONFLICT)?;
        let task = snapshot
            .selected_task_id
            .as_deref()
            .and_then(|id| ws.project().task(id))
            .ok_or(StatusCode::INTERNAL_SERVER_ERROR)?;
        Ok(task_summary(task, ws.project()))
    }

    pub fn task(&self, key: &str, id: &str) -> Result<Value> {
        let ws = self.open(key)?;
        let project = ws.project();
        let task = project.task(id).ok_or(StatusCode::NOT_FOUND)?;
        let mut value = task_summary(task, project);
        value["createdAt"] = json!(task.created_at);
        if let Some(ir) = project.current_ir(id) {
            value["knowledge"] = json!({
                "sources": ir.sources.len(), "nodes": ir.nodes.len(), "edges": ir.edges.len()
            });
        }
        Ok(value)
    }

    // Read-only delivery of the task's latest retained illustration. The JSON
    // stored_path is never trusted; only generated/<sha256> inside the checked
    // project folder is read, and nothing about failures is logged.
    pub fn task_image(&self, key: &str, id: &str) -> Result<(String, Vec<u8>)> {
        let ws = self.open(key)?;
        let project = ws.project();
        project.task(id).ok_or(StatusCode::NOT_FOUND)?;
        let image = project
            .generated_images
            .as_deref()
            .unwrap_or_default()
            .iter()
            .rev()
            .find(|image| image.task_id == id)
            .ok_or(StatusCode::NOT_FOUND)?;
        if image.sha256.len() != 64
            || !image
                .sha256
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || image.byte_len == 0
            || image.byte_len > MAX_IMAGE_BYTES
            || !matches!(
                image.mime_type.as_str(),
                "image/png" | "image/jpeg" | "image/webp"
            )
        {
            return Err(StatusCode::FORBIDDEN);
        }
        let directory = ws.root().join("generated");
        if !directory.exists() {
            return Err(StatusCode::NOT_FOUND);
        }
        check_dir(&directory).map_err(|_| StatusCode::FORBIDDEN)?;
        let path = directory.join(&image.sha256);
        let meta = checked_metadata(&path).map_err(|e| {
            if e.kind() == io::ErrorKind::NotFound {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::FORBIDDEN
            }
        })?;
        if !meta.is_file()
            || meta.len() != image.byte_len
            || fs::canonicalize(&path).map_err(|_| StatusCode::FORBIDDEN)? != path
        {
            return Err(StatusCode::FORBIDDEN);
        }
        let file = fs::File::open(&path).map_err(|_| StatusCode::FORBIDDEN)?;
        let opened = file.metadata().map_err(|_| StatusCode::FORBIDDEN)?;
        if !opened.is_file() || opened.len() != image.byte_len {
            return Err(StatusCode::FORBIDDEN);
        }
        let mut bytes = Vec::new();
        file.take(MAX_IMAGE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| StatusCode::FORBIDDEN)?;
        if bytes.len() as u64 != image.byte_len
            || format!("{:x}", Sha256::digest(&bytes)) != image.sha256
            || !mime_matches_bytes(&image.mime_type, &bytes)
        {
            return Err(StatusCode::FORBIDDEN);
        }
        Ok((image.mime_type.clone(), bytes))
    }
}
