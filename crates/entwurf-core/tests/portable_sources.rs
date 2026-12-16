use entwurf_core::{
    ingest::{ingest_paths, ingest_project_paths, IngestOptions},
    project::{Project, VersionReason},
    provenance::validate_provenance,
    storage::{save_project, ProjectPaths},
    workspace::Workspace,
    ValidationReport,
};
use std::{fs, path::PathBuf};

// Write a real project using the public storage API. No test changes the
// process working directory or touches a saved desktop workspace.
fn project_with(path: impl Fn(&str) -> String) -> (tempfile::TempDir, PathBuf, String) {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("原项目");
    let paths = ProjectPaths::new(&root);
    let mut project = Project::new("移动项目");
    let task = project.add_task("课程", None).id.clone();
    let files = [temp.path().join("01.md"), temp.path().join("02.md")];
    fs::write(&files[0], "First page").unwrap();
    fs::write(&files[1], "Second page\n\n$x=1$").unwrap();
    let mut ir = ingest_project_paths(&paths, &files, &IngestOptions::standard())
        .unwrap()
        .into_ir(&project.id, &task, "课程");
    let first = &mut ir.sources[0];
    first.stored_path = path(&first.content_hash);
    project
        .save_version(&task, ir, VersionReason::Ingested)
        .unwrap();
    save_project(&paths, &project).unwrap();
    for file in files {
        fs::remove_file(file).unwrap();
    }
    (temp, root, task)
}

fn reparse(ws: &mut Workspace, task: &str, index: usize) -> entwurf_core::Result<()> {
    let current = ws.snapshot(Some(task))?.current_version.unwrap();
    ws.reimport_source(
        task,
        &current.id,
        &current.ir.sources[index].id,
        &IngestOptions::standard(),
    )?;
    Ok(())
}

#[test]
fn portable_projects_reopen_reparse_review_and_bind_without_changing_source_order() {
    for prefix in ["sources/", "./sources/", r".\sources\", r"sources\"] {
        let (dir, root, task) = project_with(|hash| format!("{prefix}{hash}"));
        let moved = dir.path().join("另一处");
        fs::rename(&root, &moved).unwrap();
        let mut ws = Workspace::open(&moved).unwrap();
        let before = ws.project().current_ir(&task).unwrap().clone();
        reparse(&mut ws, &task, 0).unwrap();
        let parsed = ws.snapshot(Some(&task)).unwrap().current_version.unwrap();
        assert_eq!(
            serde_json::to_value(&parsed.ir.sources).unwrap(),
            serde_json::to_value(&before.sources).unwrap()
        );
        assert!(parsed.ir.nodes.iter().any(|n| n.body == "First page"));
        let review = &parsed.ir.unverified[0];
        let reviewed = ws
            .resolve_review(&task, &parsed.id, &review.id, "Confirmed against original")
            .unwrap()
            .current_version
            .unwrap();
        let target = ws
            .create_task("重新绑定", None)
            .unwrap()
            .selected_task_id
            .unwrap();
        let json = serde_json::to_string(&reviewed.ir).unwrap();
        let imported = ws
            .import_ir(&target, None, &json)
            .unwrap()
            .current_version
            .unwrap();
        assert_eq!(
            imported.ir.sources[0].stored_path,
            before.sources[0].stored_path
        );
        assert!(imported.validation.unwrap().is_passing());
        let versions = &ws.project().task(&task).unwrap().versions;
        assert_eq!(versions.len(), 3);
        assert_eq!(versions[0].ir.id, before.id);
    }
}

#[test]
fn stale_absolute_record_is_resolved_only_against_the_current_project() {
    let (dir, root, task) = project_with(|hash| format!("sources/{hash}"));
    let moved = dir.path().join("搬迁");
    fs::rename(&root, &moved).unwrap();
    let mut ws = Workspace::open(&moved).unwrap();
    let second = ws.project().current_ir(&task).unwrap().sources[1].clone();
    let old = PathBuf::from(&second.stored_path);
    assert!(old.is_absolute() && old.starts_with(&root));
    fs::create_dir_all(old.parent().unwrap()).unwrap();
    fs::write(&old, b"other project's bytes").unwrap();
    reparse(&mut ws, &task, 1).unwrap();
    let local = moved.join("sources").join(second.content_hash);
    fs::copy(&local, &old).unwrap();
    fs::remove_file(local).unwrap();
    assert!(
        reparse(&mut ws, &task, 1).is_err(),
        "must never fall back to old location"
    );
}

#[test]
fn unsafe_relative_records_and_wrong_content_never_create_versions() {
    for prefix in [
        "../sources/",
        r"..\sources\",
        "sources/../sources/",
        "elsewhere/sources/",
        "C:sources/",
        "sources/bad-",
    ] {
        let (_dir, root, task) = project_with(|hash| format!("{prefix}{hash}"));
        let mut ws = Workspace::open(&root).unwrap();
        assert!(reparse(&mut ws, &task, 0).is_err(), "accepted {prefix}");
        assert_eq!(ws.project().task(&task).unwrap().versions.len(), 1);
    }
    let (_dir, root, task) = project_with(|hash| format!("sources/{hash}"));
    let mut ws = Workspace::open(&root).unwrap();
    let page = &ws.project().current_ir(&task).unwrap().sources[0];
    let file = root.join(&page.stored_path);
    fs::write(&file, b"Other page").unwrap(); // Same length, wrong hash.
    assert!(reparse(&mut ws, &task, 0).is_err());
    fs::write(&file, b"short").unwrap();
    assert!(reparse(&mut ws, &task, 0).is_err());
    assert_eq!(ws.project().task(&task).unwrap().versions.len(), 1);
}

#[cfg(unix)]
#[test]
fn linked_original_or_source_directory_cannot_supply_evidence() {
    use std::os::unix::fs::symlink;
    for link in ["leaf", "directory"] {
        let (dir, root, task) = project_with(|hash| format!("sources/{hash}"));
        let mut ws = Workspace::open(&root).unwrap();
        let source = &ws.project().current_ir(&task).unwrap().sources[0];
        let file = root.join(&source.stored_path);
        let external = dir.path().join("outside");
        match link {
            "directory" => {
                fs::rename(root.join("sources"), &external).unwrap();
                symlink(&external, root.join("sources")).unwrap();
            }
            _ => {
                fs::rename(&file, &external).unwrap();
                symlink(&external, &file).unwrap();
            }
        }
        assert!(reparse(&mut ws, &task, 0).is_err(), "accepted {link}");
        assert_eq!(ws.project().task(&task).unwrap().versions.len(), 1);
    }
}

#[cfg(any(unix, windows))]
#[test]
fn hardlinked_original_cannot_supply_evidence() {
    let (dir, root, task) = project_with(|hash| format!("sources/{hash}"));
    let mut ws = Workspace::open(&root).unwrap();
    let source = &ws.project().current_ir(&task).unwrap().sources[0];
    fs::hard_link(root.join(&source.stored_path), dir.path().join("outside")).unwrap();
    assert!(reparse(&mut ws, &task, 0).is_err());
    assert_eq!(ws.project().task(&task).unwrap().versions.len(), 1);
}

#[test]
fn project_sources_enforce_the_upload_size_count_and_nonempty_limits() {
    let temp = tempfile::tempdir().unwrap();
    let paths = ProjectPaths::new(temp.path().join("项目"));
    let options = IngestOptions::standard();

    let empty = temp.path().join("empty.md");
    fs::write(&empty, []).unwrap();
    let error = ingest_project_paths(&paths, &[empty], &options)
        .unwrap_err()
        .to_string();
    assert!(error.contains("1 byte and 32 MiB"), "{error}");

    let oversized = temp.path().join("oversized.md");
    fs::write(&oversized, vec![b'a'; 32 * 1024 * 1024 + 1]).unwrap();
    let error = ingest_project_paths(&paths, &[oversized], &options)
        .unwrap_err()
        .to_string();
    assert!(error.contains("1 byte and 32 MiB"), "{error}");

    let many: Vec<_> = (0..65)
        .map(|index| {
            let file = temp.path().join(format!("{index}.md"));
            fs::write(&file, format!("Page {index}")).unwrap();
            file
        })
        .collect();
    let error = ingest_project_paths(&paths, &many, &options)
        .unwrap_err()
        .to_string();
    assert!(error.contains("at most 64"), "{error}");

    let (dir, root, _task) = project_with(|hash| format!("sources/{hash}"));
    let mut ws = Workspace::open(&root).unwrap();
    let style = dir.path().join("oversized.png");
    fs::write(&style, vec![0u8; 32 * 1024 * 1024 + 1]).unwrap();
    let error = ws
        .import_style_images(&[style])
        .unwrap_err()
        .to_string();
    assert!(error.contains("1 byte and 32 MiB"), "{error}");
}

#[test]
fn standalone_selected_files_are_bound_once_and_serialized_relative_paths_are_not_followed() {
    let relative = PathBuf::from("../../fixtures/public/probability-chapter.md");
    let mut ir = ingest_paths(std::slice::from_ref(&relative), &IngestOptions::standard())
        .unwrap()
        .into_ir("p", "t", "Probability");
    assert!(PathBuf::from(&ir.sources[0].stored_path).is_absolute());
    let mut original = ValidationReport::new();
    validate_provenance(&ir, &mut original);
    assert!(!original
        .findings
        .iter()
        .any(|f| f.code == "source_integrity"));
    ir.sources[0].stored_path = relative.display().to_string();
    let mut unbound = ValidationReport::new();
    validate_provenance(&ir, &mut unbound);
    assert!(unbound
        .findings
        .iter()
        .any(|f| f.code == "source_integrity"));
}
