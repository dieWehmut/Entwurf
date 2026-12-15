use entwurf_core::{
    ingest::{hash_bytes, IngestOptions},
    project::GeneratedImage,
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
