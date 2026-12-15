use entwurf_core::{
    ingest::{hash_bytes, IngestOptions},
    project::GeneratedImage,
    storage::{save_project, ProjectPaths},
    workspace::Workspace,
};
use std::fs;

const PNG: &[u8] = include_bytes!("../../../fixtures/public/ingestion/bilingual.png");

fn moved_project() -> (tempfile::TempDir, Workspace, GeneratedImage) {
    let dir = tempfile::tempdir().unwrap();
    let original = dir.path().join("原项目");
    let moved = dir.path().join("搬迁后的项目");
    let mut ws = Workspace::create(&original, "Portable images").unwrap();
    let task = ws
        .create_task("Lesson", None)
        .unwrap()
        .selected_task_id
        .unwrap();
    let file = dir.path().join("lesson.md");
    fs::write(&file, "# Lesson\n\nExample.").unwrap();
    let version = ws
        .import_sources(&task, &[file], &IngestOptions::standard())
        .unwrap()
        .current_version
        .unwrap()
        .id;
    let saved = ws
        .import_generated_image(
            &task,
            &version,
            "run-one",
            &"a".repeat(64),
            PNG,
            &hash_bytes(PNG),
            "image/png",
        )
        .unwrap();
    let image = saved.project.generated_images.unwrap().remove(0);
    drop(ws);
    fs::rename(original, &moved).unwrap();
    (dir, Workspace::open(moved).unwrap(), image)
}

#[test]
fn moved_project_reads_and_retries_the_original_without_rewriting_history() {
    let (_dir, mut ws, image) = moved_project();
    let path = ws.generated_image_path(&image.task_id, &image.id).unwrap();
    assert_eq!(
        path,
        fs::canonicalize(ws.root())
            .unwrap()
            .join("generated")
            .join(&image.sha256)
    );
    assert_eq!(fs::read(path).unwrap(), PNG);
    let audit = ws.project().audit.len();
    let retried = ws
        .import_generated_image(
            &image.task_id,
            &image.base_version_id,
            &image.run_id,
            &image.prompt_sha256,
            PNG,
            &image.sha256,
            &image.mime_type,
        )
        .unwrap();
    assert_eq!(retried.project.audit.len(), audit);
    assert_eq!(retried.project.generated_images.unwrap(), [image]);
}

#[test]
fn a_stale_absolute_path_is_never_a_fallback_for_damaged_or_missing_bytes() {
    let (_dir, ws, image) = moved_project();
    let old = std::path::Path::new(&image.stored_path);
    fs::create_dir_all(old.parent().unwrap()).unwrap();
    fs::write(old, b"contents of an unrelated project").unwrap();
    let lookup = || ws.generated_image_path(&image.task_id, &image.id);
    let current = lookup().unwrap();
    assert_eq!(fs::read(&current).unwrap(), PNG);
    assert!(ws.generated_image_path("another-task", &image.id).is_err());
    fs::write(old, PNG).unwrap();
    let mut changed = PNG.to_vec();
    changed[0] ^= 1;
    fs::write(&current, changed).unwrap();
    assert!(lookup().unwrap_err().to_string().contains("SHA-256"));
    fs::write(&current, b"short").unwrap();
    assert!(lookup().is_err());
    fs::remove_file(current).unwrap();
    assert!(lookup().is_err());
}

// Load a portable copy with a different serialized record, leaving the original
// database and its immutable history untouched.
fn read_copy(ws: &Workspace, record: GeneratedImage) -> entwurf_core::Result<Vec<u8>> {
    let dir = tempfile::tempdir().unwrap();
    let paths = ProjectPaths::new(dir.path());
    let mut project = ws.project().clone();
    project.generated_images = Some(vec![record.clone()]);
    save_project(&paths, &project).unwrap();
    fs::create_dir_all(dir.path().join("generated")).unwrap();
    fs::write(dir.path().join("generated").join(hash_bytes(PNG)), PNG).unwrap();
    let copy = Workspace::open(dir.path()).unwrap();
    let path = copy.generated_image_path(&record.task_id, &record.id)?;
    Ok(fs::read(path).unwrap())
}

#[test]
fn only_portable_or_legacy_locations_with_the_exact_filename_are_accepted() {
    let (_dir, ws, image) = moved_project();
    for prefix in [
        "generated/",
        "./generated/",
        r".\generated\",
        r"C:\previous\generated\",
        r"\\?\C:\previous\generated\",
    ] {
        let mut record = image.clone();
        record.stored_path = format!("{prefix}{}", image.sha256);
        assert_eq!(read_copy(&ws, record).unwrap(), PNG);
    }
    for prefix in [
        "../generated/",
        r"..\generated\",
        "other/generated/",
        "/tmp/../generated/",
        "sources/",
        "generated/wrong-",
    ] {
        let mut record = image.clone();
        record.stored_path = format!("{prefix}{}", image.sha256);
        assert!(read_copy(&ws, record).is_err(), "accepted {prefix}");
    }
    for field in ["width", "height", "mime", "length"] {
        let mut record = image.clone();
        match field {
            "width" => record.width += 1,
            "height" => record.height += 1,
            "mime" => record.mime_type = "image/jpeg".into(),
            _ => record.byte_len += 1,
        }
        assert!(read_copy(&ws, record).is_err(), "accepted altered {field}");
    }
}

#[cfg(any(unix, windows))]
#[test]
fn even_matching_image_bytes_must_not_be_hardlinked_outside_the_project() {
    let (dir, ws, image) = moved_project();
    let file = ws.root().join("generated").join(&image.sha256);
    fs::hard_link(file, dir.path().join("outside")).unwrap();
    assert!(ws.generated_image_path(&image.task_id, &image.id).is_err());
}

#[cfg(unix)]
#[test]
fn redirected_image_and_directory_are_rejected_after_a_move() {
    use std::os::unix::fs::symlink;
    let (dir, ws, image) = moved_project();
    let folder = ws.root().join("generated");
    let file = folder.join(&image.sha256);
    let outside = dir.path().join("outside");
    fs::rename(&file, &outside).unwrap();
    symlink(&outside, &file).unwrap();
    assert!(ws.generated_image_path(&image.task_id, &image.id).is_err());
    fs::remove_file(&file).unwrap();
    fs::rename(outside, file).unwrap();
    let other = dir.path().join("another folder");
    fs::rename(&folder, &other).unwrap();
    symlink(other, folder).unwrap();
    assert!(ws.generated_image_path(&image.task_id, &image.id).is_err());
}
