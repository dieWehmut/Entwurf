//! SQLite WAL persistence with portable JSON recovery and immutable IR snapshots.

use crate::files as fs;
use std::collections::HashSet;
use std::io::Read;
#[cfg(not(feature = "browser"))]
use std::io::Write;
use std::path::{Path, PathBuf};
#[cfg(not(feature = "browser"))]
use std::time::Duration;

#[cfg(not(feature = "browser"))]
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::contracts;
use crate::error::{EntwurfError, Result};
use crate::ir::{KnowledgeIr, SourceFile};
use crate::project::{Project, TaskVersion};

pub const PROJECT_FILE: &str = "project.json";
pub const DATABASE_FILE: &str = "project.sqlite3";
pub const IR_FILE: &str = "knowledge.ir.json";
#[cfg(not(feature = "browser"))]
const DATABASE_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectPaths {
    pub root: PathBuf,
}

#[cfg(all(windows, not(feature = "browser")))]
fn reparse_point(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

impl ProjectPaths {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }
    pub fn project_file(&self) -> PathBuf {
        self.root.join(PROJECT_FILE)
    }
    pub fn database_file(&self) -> PathBuf {
        self.root.join(DATABASE_FILE)
    }
    pub fn sources_dir(&self) -> PathBuf {
        self.root.join("sources")
    }
    /// A saved location may belong to an earlier copy of the project. Check
    /// only its shape. The current project and the digest select the file.
    fn check_stored_location(&self, folder: &str, digest: &str, recorded: &str) -> Result<()> {
        let stored = recorded.replace('\\', "/");
        let relative = format!("{folder}/{digest}");
        let absolute = stored.starts_with('/')
            || (stored.starts_with(|c: char| c.is_ascii_alphabetic())
                && stored.get(1..3) == Some(":/"));
        let legacy = !fs::path_is_absolute(&self.root)
            && Path::new(recorded) == self.root.join(folder).join(digest);
        if stored.contains('\0')
            || stored.split('/').any(|part| part == "..")
            || !(stored.strip_prefix("./").unwrap_or(&stored) == relative
                || legacy
                || (absolute && stored.ends_with(&format!("/{relative}"))))
        {
            return Err(EntwurfError::InvalidInput(
                "invalid retained file location".into(),
            ));
        }
        Ok(())
    }

    /// A new import has no recorded location. Existing metadata must never
    /// cause directories to be created or a stale absolute path to be opened.
    fn retained_location(
        &self,
        folder: &str,
        digest: &str,
        recorded: Option<&str>,
    ) -> Result<PathBuf> {
        if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(EntwurfError::InvalidInput(
                "invalid retained file hash".into(),
            ));
        }
        if let Some(recorded) = recorded {
            self.check_stored_location(folder, digest, recorded)?;
        }
        let creating = recorded.is_none();
        let root = fs::canonicalize(&self.root).map_err(|e| EntwurfError::read(&self.root, e))?;
        let dir = root.join(folder);
        if creating {
            fs::create_dir_all(&dir).map_err(|e| EntwurfError::write(&dir, e))?;
        }
        let invalid = || {
            EntwurfError::InvalidInput(
                "retained file is outside project-owned content-addressed storage".into(),
            )
        };
        #[cfg(not(feature = "browser"))]
        {
            let meta = fs::symlink_metadata(&dir).map_err(|e| EntwurfError::read(&dir, e))?;
            if !meta.is_dir() {
                return Err(invalid());
            }
            #[cfg(windows)]
            if reparse_point(&meta) {
                return Err(invalid());
            }
        }
        if fs::canonicalize(&dir).map_err(|e| EntwurfError::read(&dir, e))? != dir {
            return Err(invalid());
        }
        let path = dir.join(digest);
        #[cfg(not(feature = "browser"))]
        match fs::symlink_metadata(&path) {
            Ok(meta) => {
                if !meta.is_file() {
                    return Err(invalid());
                }
                #[cfg(unix)]
                if std::os::unix::fs::MetadataExt::nlink(&meta) != 1 {
                    return Err(invalid());
                }
                #[cfg(windows)]
                if reparse_point(&meta)
                    || fs::File::open(&path)
                        .and_then(winapi_util::file::information)
                        .map_err(|e| EntwurfError::read(&path, e))?
                        .number_of_links()
                        != 1
                {
                    return Err(invalid());
                }
            }
            Err(e) if creating && e.kind() == std::io::ErrorKind::NotFound => return Ok(path),
            Err(e) => return Err(EntwurfError::read(&path, e)),
        }
        #[cfg(feature = "browser")]
        if creating && !fs::exists(&path) {
            return Ok(path);
        }
        if fs::canonicalize(&path).map_err(|e| EntwurfError::read(&path, e))? != path {
            return Err(invalid());
        }
        Ok(path)
    }
    pub(crate) fn generated_location(
        &self,
        digest: &str,
        recorded: Option<&str>,
    ) -> Result<PathBuf> {
        self.retained_location("generated", digest, recorded)
    }
    pub(crate) fn open_retained(&self, source: &SourceFile) -> Result<(PathBuf, fs::File)> {
        let path =
            self.retained_location("sources", &source.content_hash, Some(&source.stored_path))?;
        let file = fs::File::open(&path).map_err(|e| EntwurfError::read(&path, e))?;
        let meta = file.metadata().map_err(|e| EntwurfError::read(&path, e))?;
        if !meta.is_file() || meta.len() != source.byte_len {
            return Err(EntwurfError::InvalidInput(
                "retained source size differs from its imported identity".into(),
            ));
        }
        Ok((path, file))
    }
    pub(crate) fn read_retained(&self, source: &SourceFile) -> Result<(PathBuf, Vec<u8>)> {
        let (path, mut file) = self.open_retained(source)?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)
            .map_err(|e| EntwurfError::read(&path, e))?;
        if bytes.len() as u64 != source.byte_len || hash(&bytes) != source.content_hash {
            return Err(EntwurfError::InvalidInput(
                "retained original differs from imported hash".into(),
            ));
        }
        Ok((path, bytes))
    }
    pub fn versions_dir(&self) -> PathBuf {
        self.root.join("versions")
    }
    pub fn exports_dir(&self) -> PathBuf {
        self.root.join("exports")
    }
    pub fn logs_dir(&self) -> PathBuf {
        self.root.join("logs")
    }
    pub fn ensure(&self) -> Result<()> {
        for dir in [
            self.root.clone(),
            self.sources_dir(),
            self.versions_dir(),
            self.exports_dir(),
            self.logs_dir(),
        ] {
            fs::create_dir_all(&dir).map_err(|e| EntwurfError::write(&dir, e))?;
        }
        Ok(())
    }
}

fn corrupt(path: &Path, reason: impl ToString) -> EntwurfError {
    EntwurfError::CorruptState {
        path: path.to_owned(),
        reason: reason.to_string(),
    }
}
fn json<T: Serialize + ?Sized>(value: &T) -> Result<Vec<u8>> {
    serde_json::to_vec_pretty(value).map_err(|e| EntwurfError::Contract(e.to_string()))
}
fn component(value: &str) -> Result<()> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        return Err(EntwurfError::InvalidInput(format!(
            "unsafe file identity: {value}"
        )));
    }
    Ok(())
}
fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

// Serializes SQLite commit + JSON mirror across processes on Windows and Unix.
#[cfg(not(feature = "browser"))]
fn lock_project(paths: &ProjectPaths) -> Result<fs::File> {
    paths.ensure()?;
    let path = paths.root.join(".project.lock");
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .map_err(|e| EntwurfError::write(&path, e))?;
    file.lock().map_err(|e| EntwurfError::write(&path, e))?;
    Ok(file)
}

#[cfg(not(feature = "browser"))]
fn connect(paths: &ProjectPaths) -> Result<Connection> {
    paths.ensure()?;
    let mut connection = Connection::open(paths.database_file())?;
    connection.busy_timeout(Duration::from_secs(5))?;
    let version: u32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version > DATABASE_VERSION {
        return Err(corrupt(
            &paths.database_file(),
            format!("unsupported database schema {version}"),
        ));
    }
    connection.pragma_update(None, "journal_mode", "WAL")?;
    connection.pragma_update(None, "synchronous", "FULL")?;
    connection.pragma_update(None, "foreign_keys", true)?;
    if version == 0 {
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch("CREATE TABLE project (id TEXT PRIMARY KEY, data TEXT NOT NULL);
            CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id), ordinal INTEGER NOT NULL, data TEXT NOT NULL);
            CREATE TABLE versions (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), revision INTEGER NOT NULL, immutable TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(task_id, revision));
            CREATE TABLE audit (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id), ordinal INTEGER NOT NULL, data TEXT NOT NULL);
            PRAGMA user_version = 1;")?;
        tx.commit()?;
    }
    Ok(connection)
}

fn validate_project(project: &Project) -> Result<()> {
    contracts::validate_json(
        "project.schema.json",
        &serde_json::to_value(project).map_err(|e| EntwurfError::Contract(e.to_string()))?,
    )?;
    if project.schema_version != 1 {
        return Err(EntwurfError::Contract(format!(
            "unsupported project schema {}",
            project.schema_version
        )));
    }
    component(&project.id)?;
    if project.name.trim().is_empty() {
        return Err(EntwurfError::InvalidInput("project name is empty".into()));
    }
    contracts::validate_style(&project.style)?;
    let mut task_ids = HashSet::new();
    let mut version_ids = HashSet::new();
    for task in &project.tasks {
        component(&task.id)?;
        if task.schema_version != 1 || task.title.trim().is_empty() || !task_ids.insert(&task.id) {
            return Err(EntwurfError::Contract("invalid/duplicate task".into()));
        }
        let mut revisions = HashSet::new();
        for version in &task.versions {
            component(&version.id)?;
            if version.revision == 0
                || !revisions.insert(version.revision)
                || !version_ids.insert(&version.id)
            {
                return Err(EntwurfError::Contract("invalid/duplicate version".into()));
            }
            contracts::validate_ir(&version.ir)?;
            if version.ir.project_id != project.id || version.ir.task_id != task.id {
                return Err(EntwurfError::Contract(
                    "IR does not belong to project/task".into(),
                ));
            }
            if version
                .validation
                .as_ref()
                .is_some_and(|v| v.schema_version != 1)
            {
                return Err(EntwurfError::Contract(
                    "unsupported validation schema".into(),
                ));
            }
        }
        if task
            .current_version
            .as_ref()
            .is_some_and(|id| !task.versions.iter().any(|v| &v.id == id))
        {
            return Err(EntwurfError::Contract("current version is missing".into()));
        }
    }
    let mut image_ids = HashSet::new();
    let mut image_runs = HashSet::new();
    let mut image_hashes = HashSet::new();
    for image in project.generated_images.as_deref().unwrap_or_default() {
        component(&image.id)?;
        if !image_ids.insert(&image.id)
            || !image_runs.insert(&image.run_id)
            || !image_hashes.insert(&image.sha256)
            || u64::from(image.width) * u64::from(image.height) > 64_000_000
            || !project
                .task(&image.task_id)
                .is_some_and(|t| t.versions.iter().any(|v| v.id == image.base_version_id))
        {
            return Err(EntwurfError::Contract(
                "invalid generated image ownership or duplicate identity".into(),
            ));
        }
    }
    let mut audit_ids = HashSet::new();
    for event in &project.audit {
        if event.id.is_empty()
            || !audit_ids.insert(&event.id)
            || event
                .task_id
                .as_ref()
                .is_some_and(|id| !task_ids.contains(id))
        {
            return Err(EntwurfError::Contract("invalid audit identity".into()));
        }
    }
    Ok(())
}

fn immutable(version: &TaskVersion) -> Result<Vec<u8>> {
    json(&(
        version.id.clone(),
        version.revision,
        version.created_at,
        &version.reason,
        &version.ir,
        &version.source_prompt_hash,
    ))
}

fn decode_project(path: &Path, bytes: &[u8]) -> Result<Project> {
    let value = serde_json::from_slice(bytes).map_err(|e| corrupt(path, e))?;
    contracts::validate_json("project.schema.json", &value).map_err(|e| corrupt(path, e))?;
    let project: Project = serde_json::from_value(value).map_err(|e| corrupt(path, e))?;
    validate_project(&project).map_err(|e| corrupt(path, e))?;
    Ok(project)
}

fn validate_history(old: &Project, project: &Project) -> Result<()> {
    if old.id != project.id || old.created_at != project.created_at {
        return Err(EntwurfError::Contract(
            "project identity is immutable".into(),
        ));
    }
    let old_images = old.generated_images.as_deref().unwrap_or_default();
    let next_images = project.generated_images.as_deref().unwrap_or_default();
    if next_images.len() < old_images.len() || next_images[..old_images.len()] != *old_images {
        return Err(EntwurfError::Contract(
            "generated image history is immutable and append-only".into(),
        ));
    }
    // Audits and saved knowledge history may never disappear or be rewritten.
    if project.audit.len() < old.audit.len()
        || json(&project.audit[..old.audit.len()])? != json(&old.audit)?
    {
        return Err(EntwurfError::Contract(
            "audit history is append-only".into(),
        ));
    }
    for task in &old.tasks {
        let next = project
            .task(&task.id)
            .ok_or_else(|| EntwurfError::Contract("task history cannot be removed".into()))?;
        for version in &task.versions {
            let next_version = next
                .versions
                .iter()
                .find(|v| v.id == version.id)
                .ok_or_else(|| {
                    EntwurfError::Contract("version history cannot be removed".into())
                })?;
            if immutable(version)? != immutable(next_version)? {
                return Err(EntwurfError::Contract(
                    "saved version knowledge is immutable".into(),
                ));
            }
            if let Some(history) = &version.visual_repairs {
                let retained = next_version.visual_repairs.as_ref().is_some_and(|next| {
                    next.len() >= history.len() && &next[..history.len()] == history.as_slice()
                });
                if !retained {
                    return Err(EntwurfError::Contract(
                        "saved visual repair history is append-only; undo requires a new version"
                            .into(),
                    ));
                }
            }
            match (&version.gpt_import, &next_version.gpt_import) {
                (Some(old), Some(next)) => {
                    if json(&(
                        &old.visual_plan,
                        old.image_reference_present,
                        old.image_reference_applied,
                    ))? != json(&(
                        &next.visual_plan,
                        next.image_reference_present,
                        next.image_reference_applied,
                    ))? || next.warnings.len() < old.warnings.len()
                        || json(&next.warnings[..old.warnings.len()])? != json(&old.warnings)?
                    {
                        return Err(EntwurfError::Contract(
                            "saved GPT proposal is immutable and import warnings are append-only"
                                .into(),
                        ));
                    }
                }
                (None, None) => {}
                _ => {
                    return Err(EntwurfError::Contract(
                        "saved GPT import metadata cannot be added or removed".into(),
                    ))
                }
            }
        }
    }
    Ok(())
}

#[cfg(not(feature = "browser"))]
fn persist(connection: &mut Connection, paths: &ProjectPaths, project: &Project) -> Result<()> {
    validate_project(project)?;
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let previous: Option<String> = tx
        .query_row("SELECT data FROM project", [], |r| r.get(0))
        .optional()?;
    if let Some(previous) = previous {
        let old = decode_project(&paths.database_file(), previous.as_bytes())?;
        validate_history(&old, project)?;
    }
    let data = json(project)?;
    tx.execute("INSERT INTO project(id,data) VALUES (?1,?2) ON CONFLICT(id) DO UPDATE SET data=excluded.data", params![project.id, String::from_utf8_lossy(&data)])?;
    for (ordinal, task) in project.tasks.iter().enumerate() {
        tx.execute("INSERT INTO tasks(id,project_id,ordinal,data) VALUES (?1,?2,?3,?4) ON CONFLICT(id) DO UPDATE SET ordinal=excluded.ordinal,data=excluded.data", params![task.id, project.id, ordinal as i64, String::from_utf8_lossy(&json(task)?)])?;
        for version in &task.versions {
            let bytes = json(&version.ir)?;
            let path = paths
                .versions_dir()
                .join(&task.id)
                .join(&version.id)
                .join(IR_FILE);
            write_immutable(&path, &bytes)?;
            tx.execute("INSERT INTO versions(id,task_id,revision,immutable,data) VALUES (?1,?2,?3,?4,?5) ON CONFLICT(id) DO UPDATE SET data=excluded.data", params![version.id, task.id, version.revision, String::from_utf8_lossy(&immutable(version)?), String::from_utf8_lossy(&json(version)?)])?;
        }
    }
    for (ordinal, event) in project.audit.iter().enumerate() {
        tx.execute(
            "INSERT OR IGNORE INTO audit(id,project_id,ordinal,data) VALUES (?1,?2,?3,?4)",
            params![
                event.id,
                project.id,
                ordinal as i64,
                String::from_utf8_lossy(&json(event)?)
            ],
        )?;
    }
    tx.commit()?;
    // SQLite is authoritative after commit. On interruption, load repairs a stale/missing mirror.
    write_atomic(&paths.project_file(), &data)
}

/// Validate the portable snapshot for directory listings without creating a lock,
/// migrating SQLite or repairing files. Reopen the workspace before any edits.
pub fn read_project_mirror(paths: &ProjectPaths) -> Result<Option<Project>> {
    if !fs::exists(paths.project_file()) {
        return Ok(None);
    }
    let bytes =
        fs::read(paths.project_file()).map_err(|e| EntwurfError::read(paths.project_file(), e))?;
    decode_project(&paths.project_file(), &bytes).map(Some)
}

// Under the project lock, restore recoverable history whenever migrations exist
// without an authoritative project row (including interrupted initialization).
#[cfg(not(feature = "browser"))]
fn recover_committed_project(
    connection: &mut Connection,
    paths: &ProjectPaths,
    mirror: Option<Project>,
) -> Result<Option<Project>> {
    let data: Option<String> = connection
        .query_row("SELECT data FROM project", [], |r| r.get(0))
        .optional()?;
    if let Some(data) = data {
        return decode_project(&paths.database_file(), data.as_bytes()).map(Some);
    }
    if let Some(project) = mirror {
        persist(connection, paths, &project)?;
        return Ok(Some(project));
    }
    Ok(None)
}

#[cfg(not(feature = "browser"))]
pub fn save_project(paths: &ProjectPaths, project: &Project) -> Result<()> {
    validate_project(project)?;
    let _lock = lock_project(paths)?;
    // Decode before creating/migrating SQLite so corrupt mirrors fail unchanged.
    let mirror = read_project_mirror(paths)?;
    let mut connection = connect(paths)?;
    recover_committed_project(&mut connection, paths, mirror)?;
    persist(&mut connection, paths, project)
}

#[cfg(not(feature = "browser"))]
pub fn load_project(paths: &ProjectPaths) -> Result<Project> {
    let _lock = lock_project(paths)?;
    // Malformed snapshots are surfaced; recovery must be explicit for corrupt files.
    let mirror = read_project_mirror(paths)?;
    if !fs::exists(paths.database_file()) && mirror.is_none() {
        return Err(EntwurfError::ProjectNotFound(
            paths.root.display().to_string(),
        ));
    }
    let mut connection = connect(paths)?;
    let project = recover_committed_project(&mut connection, paths, mirror)?
        .ok_or_else(|| EntwurfError::ProjectNotFound(paths.root.display().to_string()))?;
    // Repair missing immutable files; a mismatching file is corruption, not a migration.
    for task in &project.tasks {
        for version in &task.versions {
            let path = paths
                .versions_dir()
                .join(&task.id)
                .join(&version.id)
                .join(IR_FILE);
            write_immutable(&path, &json(&version.ir)?)?;
        }
    }
    write_atomic(&paths.project_file(), &json(&project)?)?;
    Ok(project)
}

/// Rebuild a missing database from the validated portable project snapshot.
/// An existing database is never replaced implicitly (including a corrupt one).
#[cfg(not(feature = "browser"))]
pub fn rebuild_database(paths: &ProjectPaths) -> Result<Project> {
    let _lock = lock_project(paths)?;
    rebuild_database_locked(paths)
}

#[cfg(not(feature = "browser"))]
fn rebuild_database_locked(paths: &ProjectPaths) -> Result<Project> {
    if fs::exists(paths.database_file()) {
        return Err(EntwurfError::InvalidInput(
            "remove or quarantine existing database before rebuilding".into(),
        ));
    }
    let mirror = read_project_mirror(paths)?
        .ok_or_else(|| EntwurfError::ProjectNotFound(paths.root.display().to_string()))?;
    let mut connection = connect(paths)?;
    recover_committed_project(&mut connection, paths, Some(mirror))?
        .ok_or_else(|| EntwurfError::ProjectNotFound(paths.root.display().to_string()))
}

pub fn save_ir(paths: &ProjectPaths, task_id: &str, ir: &KnowledgeIr) -> Result<PathBuf> {
    component(task_id)?;
    if task_id != ir.task_id {
        return Err(EntwurfError::InvalidInput(
            "IR does not belong to snapshot task".into(),
        ));
    }
    contracts::validate_ir(ir)?;
    paths.ensure()?;
    let bytes = json(ir)?;
    let path = paths
        .versions_dir()
        .join(task_id)
        .join(hash(&bytes))
        .join(IR_FILE);
    write_immutable(&path, &bytes)?;
    Ok(path)
}

pub fn load_ir(path: &Path) -> Result<KnowledgeIr> {
    let bytes = fs::read(path).map_err(|e| EntwurfError::read(path, e))?;
    let value = serde_json::from_slice(&bytes).map_err(|e| corrupt(path, e))?;
    contracts::validate_json("knowledge-ir.schema.json", &value).map_err(|e| corrupt(path, e))?;
    serde_json::from_value(value).map_err(|e| corrupt(path, e))
}

pub fn copy_source(
    paths: &ProjectPaths,
    source: &Path,
    expected_hash: &str,
    _name: &str,
) -> Result<PathBuf> {
    let bytes = fs::read(source).map_err(|e| EntwurfError::read(source, e))?;
    let actual_hash = hash(&bytes);
    if actual_hash != expected_hash {
        return Err(EntwurfError::InvalidInput(
            "source SHA-256 does not match supplied hash".into(),
        ));
    }
    paths.ensure()?;
    let path = paths.retained_location("sources", &actual_hash, None)?;
    write_immutable(&path, &bytes)?;
    Ok(paths.sources_dir().join(actual_hash))
}

#[cfg(not(feature = "browser"))]
fn write_immutable(path: &Path, bytes: &[u8]) -> Result<()> {
    if fs::exists(path) {
        let existing = fs::read(path).map_err(|e| EntwurfError::read(path, e))?;
        if existing == bytes {
            return Ok(());
        }
        return Err(corrupt(path, "immutable file differs from saved knowledge"));
    }
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent).map_err(|e| EntwurfError::write(parent, e))?;
    let mut temp =
        tempfile::NamedTempFile::new_in(parent).map_err(|e| EntwurfError::write(parent, e))?;
    temp.write_all(bytes)
        .map_err(|e| EntwurfError::write(path, e))?;
    temp.as_file()
        .sync_all()
        .map_err(|e| EntwurfError::write(path, e))?;
    match temp.persist_noclobber(path) {
        Ok(_) => sync_parent(parent),
        Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => {
            if fs::read(path).map_err(|e| EntwurfError::read(path, e))? == bytes {
                Ok(())
            } else {
                Err(corrupt(path, "conflicting immutable file"))
            }
        }
        Err(e) => Err(EntwurfError::write(path, e.error)),
    }
}

#[cfg(not(feature = "browser"))]
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent).map_err(|e| EntwurfError::write(parent, e))?;
    let mut temp =
        tempfile::NamedTempFile::new_in(parent).map_err(|e| EntwurfError::write(parent, e))?;
    temp.write_all(bytes)
        .map_err(|e| EntwurfError::write(path, e))?;
    temp.as_file()
        .sync_all()
        .map_err(|e| EntwurfError::write(path, e))?;
    // tempfile uses replacement semantics on Windows, unlike std::fs::rename.
    temp.persist(path)
        .map_err(|e| EntwurfError::write(path, e.error))?;
    sync_parent(parent)
}

#[cfg(not(feature = "browser"))]
fn sync_parent(parent: &Path) -> Result<()> {
    #[cfg(unix)]
    fs::File::open(parent)
        .and_then(|file| file.sync_all())
        .map_err(|e| EntwurfError::write(parent, e))?;
    let _ = parent;
    Ok(())
}

pub fn write_text(path: &Path, text: &str) -> Result<()> {
    write_atomic(path, text.as_bytes())
}

/// Compatibility entry point retained for callers; applies real SQLite migrations.
#[cfg(not(feature = "browser"))]
pub fn migrate_placeholder(paths: &ProjectPaths) -> Result<()> {
    let _lock = lock_project(paths)?;
    connect(paths).map(|_| ())
}
#[cfg(all(test, not(feature = "browser")))]
mod tests {
    use super::*;
    use crate::project::{Project, VersionReason};

    fn sample_project() -> Project {
        let mut project = Project::new("中文 项目");
        let task = project.add_task("Chapter", None).id.clone();
        project
            .save_version(
                &task,
                KnowledgeIr::empty(&project.id, &task, "原始公式"),
                VersionReason::Ingested,
            )
            .unwrap();
        project
    }

    #[test]
    fn reopen_uses_wal_database_and_recovers_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let paths = ProjectPaths::new(dir.path());
        let project = sample_project();
        save_project(&paths, &project).unwrap();
        assert!(dir.path().join("project.sqlite3").exists());
        fs::remove_file(paths.project_file()).unwrap();
        assert_eq!(
            serde_json::to_value(load_project(&paths).unwrap()).unwrap(),
            serde_json::to_value(&project).unwrap()
        );
        assert!(paths.project_file().exists());
    }

    #[test]
    fn version_files_are_append_only_and_changes_are_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let paths = ProjectPaths::new(dir.path());
        let mut project = sample_project();
        save_project(&paths, &project).unwrap();
        let mut ir = project.tasks[0].versions[0].ir.clone();
        let first = save_ir(&paths, &ir.task_id, &ir).unwrap();
        let original = fs::read(&first).unwrap();
        ir.title = "changed".into();
        let second = save_ir(&paths, &ir.task_id, &ir).unwrap();
        assert_ne!(first, second);
        assert_eq!(fs::read(first).unwrap(), original);
        project.tasks[0].versions[0].ir.title = "mutated history".into();
        assert!(save_project(&paths, &project).is_err());
        assert_eq!(
            load_project(&paths).unwrap().tasks[0].versions[0].ir.title,
            "原始公式"
        );
    }

    #[test]
    fn copied_sources_deduplicate_across_extensions_and_verify_hash() {
        use sha2::{Digest, Sha256};
        let dir = tempfile::tempdir().unwrap();
        let paths = ProjectPaths::new(dir.path().join("project"));
        let a = dir.path().join("a.md");
        let b = dir.path().join("b.txt");
        fs::write(&a, "same content").unwrap();
        fs::write(&b, "same content").unwrap();
        let hash = format!("{:x}", Sha256::digest(b"same content"));
        assert_eq!(
            copy_source(&paths, &a, &hash, "a").unwrap(),
            copy_source(&paths, &b, &hash, "b").unwrap()
        );
        assert!(copy_source(&paths, &a, &"0".repeat(64), "bad").is_err());
        assert!(copy_source(&paths, &a, "../escape", "bad").is_err());
    }

    #[test]
    fn invalid_ir_schema_is_rejected_on_load_and_save() {
        let dir = tempfile::tempdir().unwrap();
        let paths = ProjectPaths::new(dir.path());
        let mut ir = KnowledgeIr::empty("p", "t", "title");
        ir.schema_version = 2;
        assert!(save_ir(&paths, "t", &ir).is_err());
        let path = dir.path().join("invalid.json");
        fs::write(&path, serde_json::to_vec(&ir).unwrap()).unwrap();
        assert!(matches!(
            load_ir(&path),
            Err(EntwurfError::CorruptState { .. })
        ));
    }

    #[test]
    fn recovery_rejects_missing_nested_schema_version() {
        let dir = tempfile::tempdir().unwrap();
        let paths = ProjectPaths::new(dir.path());
        paths.ensure().unwrap();
        let mut value = serde_json::to_value(sample_project()).unwrap();
        value["tasks"][0]["versions"][0]["ir"]
            .as_object_mut()
            .unwrap()
            .remove("schema_version");
        fs::write(paths.project_file(), serde_json::to_vec(&value).unwrap()).unwrap();
        assert!(matches!(
            load_project(&paths),
            Err(EntwurfError::CorruptState { .. })
        ));
        assert!(!paths.database_file().exists());
    }

    #[test]
    fn empty_migrated_database_recovers_mirror_before_rejecting_history_changes() {
        for change in ["version removal", "audit rewrite", "identity replacement"] {
            let dir = tempfile::tempdir().unwrap();
            let paths = ProjectPaths::new(dir.path());
            let original = sample_project();
            save_project(&paths, &original).unwrap();
            fs::remove_file(paths.database_file()).unwrap();
            migrate_placeholder(&paths).unwrap();
            let original_mirror = fs::read(paths.project_file()).unwrap();
            let mut edited = original.clone();
            match change {
                "version removal" => {
                    edited.tasks[0].versions.clear();
                    edited.tasks[0].current_version = None;
                }
                "audit rewrite" => edited.audit[0].detail = "rewritten".into(),
                _ => edited = Project::new("replacement"),
            }
            assert!(save_project(&paths, &edited).is_err(), "accepted {change}");
            assert_eq!(fs::read(paths.project_file()).unwrap(), original_mirror);
            let recovered = load_project(&paths).unwrap();
            assert_eq!(
                serde_json::to_value(&recovered).unwrap(),
                serde_json::to_value(&original).unwrap()
            );
            // Reopening uses the recovered authoritative row, not just the mirror.
            fs::remove_file(paths.project_file()).unwrap();
            assert_eq!(
                serde_json::to_value(load_project(&paths).unwrap()).unwrap(),
                serde_json::to_value(original).unwrap()
            );
        }
    }

    #[test]
    fn empty_migrated_database_recovers_mirror_before_appending_new_version() {
        let dir = tempfile::tempdir().unwrap();
        let paths = ProjectPaths::new(dir.path());
        let mut project = sample_project();
        save_project(&paths, &project).unwrap();
        let original_ir = serde_json::to_value(&project.tasks[0].versions[0].ir).unwrap();
        fs::remove_file(paths.database_file()).unwrap();
        migrate_placeholder(&paths).unwrap();
        let task_id = project.tasks[0].id.clone();
        let mut next_ir = project.tasks[0].versions[0].ir.clone();
        next_ir.title = "new version".into();
        project
            .save_version(&task_id, next_ir, VersionReason::UserEdited)
            .unwrap();
        save_project(&paths, &project).unwrap();
        let loaded = load_project(&paths).unwrap();
        assert_eq!(loaded.tasks[0].versions.len(), 2);
        assert_eq!(
            serde_json::to_value(&loaded.tasks[0].versions[0].ir).unwrap(),
            original_ir
        );
        assert_eq!(
            serde_json::to_value(loaded).unwrap(),
            serde_json::to_value(project).unwrap()
        );
    }

    #[test]
    fn standalone_snapshot_rejects_task_ownership_mismatch() {
        let dir = tempfile::tempdir().unwrap();
        let paths = ProjectPaths::new(dir.path());
        let ir = KnowledgeIr::empty("p", "task-b", "title");
        assert!(matches!(
            save_ir(&paths, "task-a", &ir),
            Err(EntwurfError::InvalidInput(_))
        ));
        assert!(!paths.versions_dir().exists());
        let stored = save_ir(&paths, "task-b", &ir).unwrap();
        assert_eq!(load_ir(&stored).unwrap().task_id, "task-b");
    }

    #[test]
    fn saving_after_database_loss_preserves_existing_history() {
        let dir = tempfile::tempdir().unwrap();
        let paths = ProjectPaths::new(dir.path());
        let mut project = sample_project();
        save_project(&paths, &project).unwrap();
        fs::remove_file(paths.database_file()).unwrap();
        project.tasks[0].versions.clear();
        project.tasks[0].current_version = None;
        assert!(save_project(&paths, &project).is_err());
        assert_eq!(load_project(&paths).unwrap().tasks[0].versions.len(), 1);
    }

    #[test]
    fn database_rebuild_retains_exact_ir_and_relational_records() {
        let dir = tempfile::tempdir().unwrap();
        let paths = ProjectPaths::new(dir.path());
        let project = sample_project();
        save_project(&paths, &project).unwrap();
        let db = Connection::open(paths.database_file()).unwrap();
        let wal: String = db
            .pragma_query_value(None, "journal_mode", |r| r.get(0))
            .unwrap();
        assert_eq!(wal, "wal");
        for table in ["tasks", "versions", "audit"] {
            let count: i64 = db
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert!(count > 0);
        }
        drop(db);
        fs::remove_file(paths.database_file()).unwrap();
        let rebuilt = load_project(&paths).unwrap();
        assert_eq!(
            serde_json::to_value(rebuilt).unwrap(),
            serde_json::to_value(project).unwrap()
        );
        assert!(paths.database_file().exists());
    }

    #[test]
    fn derived_outputs_can_attach_without_rewriting_ir_or_audit() {
        let dir = tempfile::tempdir().unwrap();
        let paths = ProjectPaths::new(dir.path());
        let mut project = sample_project();
        save_project(&paths, &project).unwrap();
        project.tasks[0].versions[0].validation = Some(crate::ir::ValidationReport::new());
        save_project(&paths, &project).unwrap();
        assert!(load_project(&paths).unwrap().tasks[0].versions[0]
            .validation
            .is_some());
        project.audit[0].detail = "changed history".into();
        assert!(save_project(&paths, &project).is_err());
        assert_ne!(
            load_project(&paths).unwrap().audit[0].detail,
            "changed history"
        );
    }

    #[test]
    fn future_database_version_and_corrupt_snapshots_are_not_migrated() {
        let dir = tempfile::tempdir().unwrap();
        let paths = ProjectPaths::new(dir.path());
        save_project(&paths, &sample_project()).unwrap();
        let db = Connection::open(paths.database_file()).unwrap();
        db.pragma_update(None, "user_version", 999).unwrap();
        drop(db);
        assert!(matches!(
            load_project(&paths),
            Err(EntwurfError::CorruptState { .. })
        ));
        let db = Connection::open(paths.database_file()).unwrap();
        assert_eq!(
            db.pragma_query_value(None, "user_version", |r| r.get::<_, u32>(0))
                .unwrap(),
            999
        );
    }

    #[test]
    fn project_round_trips_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let paths = ProjectPaths::new(dir.path());
        let mut project = Project::new("中文 项目");
        let task_id = project.add_task("Chapter", None).id.clone();
        project
            .save_version(
                &task_id,
                KnowledgeIr::empty(&project.id, &task_id, "Chapter"),
                VersionReason::Ingested,
            )
            .unwrap();
        save_project(&paths, &project).unwrap();
        let loaded = load_project(&paths).unwrap();
        assert_eq!(loaded.name, "中文 项目");
        assert_eq!(loaded.tasks[0].versions.len(), 1);
        assert!(!paths.project_file().with_extension("json.tmp").exists());
    }

    #[test]
    fn invalid_project_is_reported_as_corrupt() {
        let dir = tempfile::tempdir().unwrap();
        let paths = ProjectPaths::new(dir.path());
        paths.ensure().unwrap();
        fs::write(paths.project_file(), "{not json").unwrap();
        assert!(matches!(
            load_project(&paths),
            Err(EntwurfError::CorruptState { .. })
        ));
    }
}

#[cfg(feature = "browser")]
pub fn save_project(paths: &ProjectPaths, project: &Project) -> Result<()> {
    validate_project(project)?;
    if let Some(old) = read_project_mirror(paths)? {
        validate_history(&old, project)?;
    }
    paths.ensure()?;
    for task in &project.tasks {
        for version in &task.versions {
            write_immutable(
                &paths
                    .versions_dir()
                    .join(&task.id)
                    .join(&version.id)
                    .join(IR_FILE),
                &json(&version.ir)?,
            )?;
        }
    }
    write_atomic(&paths.project_file(), &json(project)?)
}
#[cfg(feature = "browser")]
pub fn load_project(paths: &ProjectPaths) -> Result<Project> {
    let project = read_project_mirror(paths)?
        .ok_or_else(|| EntwurfError::ProjectNotFound(paths.root.display().to_string()))?;
    save_project(paths, &project)?;
    Ok(project)
}
#[cfg(feature = "browser")]
pub fn rebuild_database(paths: &ProjectPaths) -> Result<Project> {
    load_project(paths)
}
#[cfg(feature = "browser")]
pub fn migrate_placeholder(paths: &ProjectPaths) -> Result<()> {
    paths.ensure()
}
#[cfg(feature = "browser")]
fn write_immutable(path: &Path, bytes: &[u8]) -> Result<()> {
    if fs::exists(path) {
        if fs::read(path).map_err(|e| EntwurfError::read(path, e))? == bytes {
            return Ok(());
        }
        return Err(corrupt(path, "immutable file differs from saved knowledge"));
    }
    write_atomic(path, bytes)
}
#[cfg(feature = "browser")]
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    fs::write(path, bytes).map_err(|e| EntwurfError::write(path, e))
}
