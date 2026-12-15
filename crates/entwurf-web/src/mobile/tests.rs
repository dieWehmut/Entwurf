use super::*;
use entwurf_core::workspace::Workspace;
use reqwest::{Client, RequestBuilder};
use std::{
    fs,
    path::PathBuf,
    time::{Duration, Instant},
};
use tempfile::TempDir;

struct Loopback {
    base: String,
    code: String,
    client: Client,
    dir: TempDir,
}

impl Loopback {
    async fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let projects = Projects::new(dir.path().join("projects")).unwrap();
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (code, app, _) = router(addr.port(), projects);
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            base: format!("http://{addr}/v1"),
            client: Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(15))
                .build()
                .unwrap(),
            code,
            dir,
        }
    }

    fn pairing(&self) -> RequestBuilder {
        self.client
            .post(format!("{}/pair", self.base))
            .json(&json!({"code":self.code}))
    }

    async fn token(&self) -> String {
        let response = self.pairing().send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        response.json::<Value>().await.unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned()
    }
}

async fn ok(request: RequestBuilder) -> Value {
    let response = request.send().await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    response.json().await.unwrap()
}

async fn rejected(request: RequestBuilder, status: StatusCode) {
    assert_eq!(request.send().await.unwrap().status(), status);
}

#[tokio::test]
async fn round_trip_with_desktop_and_concurrent_tasks() {
    let server = Loopback::start().await;
    let root = server.dir.path().join("projects");
    let mut desktop = Workspace::create(root.join("桌面 项目"), "已有项目").unwrap();
    desktop.create_task("已有任务", None).unwrap();
    let token = server.token().await;
    let url = format!("{}/projects", server.base);
    let get = |url: &str| server.client.get(url).bearer_auth(&token);
    let post = |url: &str, body: Value| server.client.post(url).bearer_auth(&token).json(&body);
    let list = ok(get(&url)).await;
    let first = &list["projects"][0];
    assert_eq!(first["id"], desktop.project().id);
    let existing = ok(get(&format!("{url}/{}", first["key"].as_str().unwrap()))).await;
    assert_eq!(existing["tasks"][0]["title"], "已有任务");

    let project = ok(post(&url, json!({"name":"手机项目"}))).await;
    let path = root.join(project["folder"].as_str().unwrap());
    assert!(path.join("project.sqlite3").is_file());
    assert!(path.join("project.json").is_file());
    let project_url = format!("{url}/{}", project["key"].as_str().unwrap());
    let tasks = format!("{project_url}/tasks");
    let (a, b) = tokio::join!(
        ok(post(&tasks, json!({"title":"圆锥曲线","chapter":"第三章"}))),
        ok(post(&tasks, json!({"title":"复习"}))),
    );
    let task = ok(get(&format!("{tasks}/{}", a["id"].as_str().unwrap()))).await;
    assert_eq!(task["chapter"], "第三章");
    assert_eq!(task["state"], "DRAFT");
    let loaded = ok(get(&project_url)).await;
    assert_eq!(loaded["taskCount"], 2);
    assert!(loaded.get("root").is_none() && loaded.get("audit").is_none());
    assert_eq!(ok(get(&url)).await["projects"].as_array().unwrap().len(), 2);

    let mut reopened = Workspace::open(path).unwrap();
    assert_eq!(reopened.project().id, project["id"]);
    assert_eq!(reopened.project().tasks.len(), 2);
    for item in [a, b] {
        let snapshot = reopened.select_task(item["id"].as_str()).unwrap();
        assert_eq!(
            snapshot
                .project
                .task(snapshot.selected_task_id.as_ref().unwrap())
                .unwrap()
                .title,
            item["title"]
        );
    }
    reopened.create_task("桌面追加", None).unwrap();
    assert_eq!(ok(get(&project_url)).await["taskCount"], 3);
}

#[tokio::test]
async fn rejects_unauthorized_requests_replay_and_browser_origins() {
    let server = Loopback::start().await;
    let url = format!("{}/projects", server.base);
    rejected(server.client.post(&url), StatusCode::UNAUTHORIZED).await;
    rejected(
        server.pairing().header(header::HOST, "example.org"),
        StatusCode::FORBIDDEN,
    )
    .await;
    rejected(
        server.pairing().header(header::ORIGIN, "null"),
        StatusCode::FORBIDDEN,
    )
    .await;
    let token = server.token().await;
    rejected(server.pairing(), StatusCode::UNAUTHORIZED).await;
    rejected(
        server.client.get(&url).bearer_auth("wrong"),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    rejected(
        server.client.get(format!("{url}?token=wrong")),
        StatusCode::FORBIDDEN,
    )
    .await;
    let emulator_host = server
        .base
        .trim_end_matches("/v1")
        .replace("http://127.0.0.1", "10.0.2.2");
    ok(server
        .client
        .get(&url)
        .header(header::HOST, emulator_host)
        .bearer_auth(&token))
    .await;
    let logout = server
        .client
        .delete(format!("{}/session", server.base))
        .bearer_auth(&token);
    assert_eq!(
        logout.send().await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    rejected(
        server.client.get(url).bearer_auth(token),
        StatusCode::UNAUTHORIZED,
    )
    .await;
}

#[tokio::test]
async fn phone_cannot_supply_paths_or_override_generated_folder() {
    let server = Loopback::start().await;
    let token = server.token().await;
    let url = format!("{}/projects", server.base);
    let create = |body: Value| server.client.post(&url).bearer_auth(&token).json(&body);
    for name in ["..", "../outside", "C:\\outside", "   ", "line\nbreak"] {
        rejected(create(json!({"name":name})), StatusCode::BAD_REQUEST).await;
    }
    rejected(
        create(json!({"name":"test","root":"../outside"})),
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await;
    rejected(
        create(json!({"name":"x".repeat(5000)})),
        StatusCode::PAYLOAD_TOO_LARGE,
    )
    .await;
    for handle in ["..%2Foutside", "..%5Coutside", "C%3A%5Coutside", "unlisted"] {
        let request = server
            .client
            .post(format!("{url}/{handle}/tasks"))
            .bearer_auth(&token)
            .json(&json!({"title":"test"}));
        rejected(request, StatusCode::NOT_FOUND).await;
    }
    assert_eq!(
        fs::read_dir(server.dir.path().join("projects"))
            .unwrap()
            .count(),
        0
    );
    assert!(!server.dir.path().join("outside").exists());
}

#[test]
fn pairing_limits_and_expiration() {
    let (code, mut session) = Session::start();
    assert!(code.len() == 6 && code.bytes().all(|c| c.is_ascii_digit()));
    for _ in 0..5 {
        assert!(session.pair("000000").is_none());
    }
    assert!(session.pair(&code).is_none());
    let (code, mut session) = Session::start();
    if let Session::Waiting { expires, .. } = &mut session {
        *expires = Instant::now();
    }
    assert!(session.pair(&code).is_none());
    let (code, mut session) = Session::start();
    let token = session.pair(&code).unwrap();
    if let Session::Paired { expires, .. } = &mut session {
        *expires = Instant::now();
    }
    assert!(!session.accepts(&token));
}

#[test]
fn linked_file_added_after_discovery_blocks_access() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("projects");
    let mut store = Projects::new(root.clone()).unwrap();
    let project = store.create("links").unwrap();
    let folder = root.join(project["folder"].as_str().unwrap());
    let outside = temp.path().join("outside");
    fs::write(&outside, "private").unwrap();
    fs::hard_link(&outside, folder.join("versions").join("linked")).unwrap();
    let key = project["key"].as_str().unwrap();
    assert_eq!(
        store.create_task(key, "拒绝", None),
        Err(StatusCode::FORBIDDEN)
    );
    assert_eq!(store.list().unwrap()["projects"], json!([]));
    assert_eq!(fs::read_to_string(outside).unwrap(), "private");
}

#[cfg(unix)]
#[test]
fn rejects_symlinked_projects_and_nested_storage() {
    use std::os::unix::fs::symlink;
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("projects");
    let mut store = Projects::new(root.clone()).unwrap();
    let outside = temp.path().join("outside");
    Workspace::create(&outside, "outside").unwrap();
    symlink(&outside, root.join("linked")).unwrap();
    let project = store.create("inside").unwrap();
    let folder = root.join(project["folder"].as_str().unwrap());
    symlink(
        outside.join("project.sqlite3"),
        folder.join("project.sqlite3-wal"),
    )
    .unwrap();
    assert_eq!(
        store.project(project["key"].as_str().unwrap()),
        Err(StatusCode::FORBIDDEN)
    );
    assert_eq!(store.list().unwrap()["projects"], json!([]));
}

// Real 1x1 PNGs; equal length so tampering tests can swap them byte-for-byte.
const PNG_A: [u8; 69] = [
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2,
    0, 0, 0, 144, 119, 83, 222, 0, 0, 0, 12, 73, 68, 65, 84, 120, 218, 99, 56, 33, 167, 1, 0, 2,
    192, 1, 15, 228, 189, 82, 21, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
];
const PNG_B: [u8; 69] = [
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2,
    0, 0, 0, 144, 119, 83, 222, 0, 0, 0, 12, 73, 68, 65, 84, 120, 218, 99, 144, 179, 57, 1, 0, 1,
    158, 1, 35, 47, 220, 12, 187, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
];

struct Images {
    server: Loopback,
    token: String,
    key: String,
    folder: PathBuf,
    task: String,
    plain: String,
}

impl Images {
    async fn start() -> Self {
        let server = Loopback::start().await;
        let token = server.token().await;
        let created = ok(server
            .client
            .post(format!("{}/projects", server.base))
            .bearer_auth(&token)
            .json(&json!({"name":"illustrated"})))
        .await;
        let key = created["key"].as_str().unwrap().to_owned();
        let folder = server
            .dir
            .path()
            .join("projects")
            .join(created["folder"].as_str().unwrap());
        let create_task = |title: &str| {
            server
                .client
                .post(format!("{}/projects/{key}/tasks", server.base))
                .bearer_auth(&token)
                .json(&json!({"title":title}))
        };
        let illustrated = ok(create_task("illustrated")).await["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let plain = ok(create_task("plain")).await["id"]
            .as_str()
            .unwrap()
            .to_owned();
        Self {
            server,
            token,
            key,
            folder,
            task: illustrated,
            plain,
        }
    }

    fn get(&self, id: &str) -> RequestBuilder {
        self.server
            .client
            .get(format!(
                "{}/projects/{}/tasks/{id}/image",
                self.server.base, self.key
            ))
            .bearer_auth(&self.token)
    }

    fn task_json(&self, id: &str) -> RequestBuilder {
        self.server
            .client
            .get(format!(
                "{}/projects/{}/tasks/{id}",
                self.server.base, self.key
            ))
            .bearer_auth(&self.token)
    }

    // Retain an image through the real desktop API so records, files and
    // versions match production exactly.
    fn import(&self, id: &str, run: &str, bytes: &[u8]) {
        let mut ws = Workspace::open(&self.folder).unwrap();
        if ws.project().task(id).unwrap().current_version.is_none() {
            let source = self.folder.join(format!("evidence-{id}.md"));
            fs::write(&source, "# Evidence\n\nA source statement.").unwrap();
            ws.import_sources(
                id,
                &[source],
                &entwurf_core::ingest::IngestOptions::standard(),
            )
            .unwrap();
        }
        let base = ws.project().task(id).unwrap().current_version.clone().unwrap();
        ws.import_generated_image(
            id,
            &base,
            run,
            &"a".repeat(64),
            bytes,
            &entwurf_core::ingest::hash_bytes(bytes),
            "image/png",
        )
        .unwrap();
    }

    fn stored(&self, bytes: &[u8]) -> PathBuf {
        self.folder
            .join("generated")
            .join(entwurf_core::ingest::hash_bytes(bytes))
    }
}

#[tokio::test]
async fn image_endpoint_serves_latest_bytes_and_pathless_metadata() {
    let fixture = Images::start().await;
    let before = ok(fixture.task_json(&fixture.task)).await;
    assert!(before.get("image").is_none());
    rejected(fixture.get(&fixture.task), StatusCode::NOT_FOUND).await;
    rejected(fixture.get(&fixture.plain), StatusCode::NOT_FOUND).await;
    rejected(fixture.get("missing-task"), StatusCode::NOT_FOUND).await;

    fixture.import(&fixture.task, "run-a", &PNG_A);
    fixture.import(&fixture.task, "run-b", &PNG_B);

    let expected = json!({
        "sha256": entwurf_core::ingest::hash_bytes(&PNG_B),
        "mimeType": "image/png", "width": 1, "height": 1
    });
    let detail = ok(fixture.task_json(&fixture.task)).await;
    assert_eq!(detail["image"], expected);
    let body = detail.to_string();
    assert!(!body.contains("stored"));
    assert!(!body.contains(fixture.folder.to_str().unwrap()));
    let project = ok(fixture
        .server
        .client
        .get(format!("{}/projects/{}", fixture.server.base, fixture.key))
        .bearer_auth(&fixture.token))
    .await;
    let tasks = project["tasks"].as_array().unwrap();
    let illustrated = tasks.iter().find(|t| t["id"] == json!(fixture.task)).unwrap();
    assert_eq!(illustrated["image"], expected);
    let plain = tasks.iter().find(|t| t["id"] == json!(fixture.plain)).unwrap();
    assert!(plain.get("image").is_none());

    for _ in 0..2 {
        let response = fixture.get(&fixture.task).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "image/png");
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(response.headers()["x-content-type-options"], "nosniff");
        assert_eq!(response.bytes().await.unwrap().as_ref(), PNG_B);
    }
    rejected(fixture.get(&fixture.plain), StatusCode::NOT_FOUND).await;
}

#[tokio::test]
async fn image_endpoint_stays_behind_the_pairing_guard() {
    let fixture = Images::start().await;
    fixture.import(&fixture.task, "run-a", &PNG_A);
    let url = format!(
        "{}/projects/{}/tasks/{}/image",
        fixture.server.base, fixture.key, fixture.task
    );
    rejected(fixture.server.client.get(&url), StatusCode::UNAUTHORIZED).await;
    rejected(
        fixture.server.client.get(&url).bearer_auth("wrong"),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    rejected(
        fixture
            .server
            .client
            .get(format!("{url}?token={}", fixture.token))
            .bearer_auth(&fixture.token),
        StatusCode::FORBIDDEN,
    )
    .await;
    rejected(
        fixture
            .server
            .client
            .get(&url)
            .bearer_auth(&fixture.token)
            .header(header::ORIGIN, "http://evil.example"),
        StatusCode::FORBIDDEN,
    )
    .await;
}

#[cfg(unix)]
#[tokio::test]
async fn image_endpoint_rejects_links_tampering_and_missing_files() {
    use std::os::unix::fs::symlink;
    // A symlinked image file is refused even when its target bytes are valid.
    let fixture = Images::start().await;
    fixture.import(&fixture.task, "run-a", &PNG_A);
    let outside = fixture.server.dir.path().join("outside.png");
    fs::write(&outside, PNG_A).unwrap();
    let stored = fixture.stored(&PNG_A);
    fs::remove_file(&stored).unwrap();
    symlink(&outside, &stored).unwrap();
    rejected(fixture.get(&fixture.task), StatusCode::FORBIDDEN).await;

    // A symlinked generated directory is refused as well.
    let fixture = Images::start().await;
    fixture.import(&fixture.task, "run-a", &PNG_A);
    let generated = fixture.folder.join("generated");
    let moved = fixture.server.dir.path().join("moved-generated");
    fs::rename(&generated, &moved).unwrap();
    symlink(&moved, &generated).unwrap();
    rejected(fixture.get(&fixture.task), StatusCode::FORBIDDEN).await;

    // Hard links out of the project are refused.
    let fixture = Images::start().await;
    fixture.import(&fixture.task, "run-a", &PNG_A);
    fs::hard_link(
        fixture.stored(&PNG_A),
        fixture.server.dir.path().join("hard.png"),
    )
    .unwrap();
    rejected(fixture.get(&fixture.task), StatusCode::FORBIDDEN).await;

    // Same-size content swaps fail the SHA-256 check.
    let fixture = Images::start().await;
    fixture.import(&fixture.task, "run-a", &PNG_A);
    fs::write(fixture.stored(&PNG_A), PNG_B).unwrap();
    rejected(fixture.get(&fixture.task), StatusCode::FORBIDDEN).await;

    // Size drift is refused before reading.
    let fixture = Images::start().await;
    fixture.import(&fixture.task, "run-a", &PNG_A);
    let mut grown = PNG_A.to_vec();
    grown.push(0);
    fs::write(fixture.stored(&PNG_A), grown).unwrap();
    rejected(fixture.get(&fixture.task), StatusCode::FORBIDDEN).await;

    // A recorded image whose file vanished is a plain 404.
    let fixture = Images::start().await;
    fixture.import(&fixture.task, "run-a", &PNG_A);
    fs::remove_file(fixture.stored(&PNG_A)).unwrap();
    rejected(fixture.get(&fixture.task), StatusCode::NOT_FOUND).await;
}

#[tokio::test]
async fn image_endpoint_ignores_json_stored_path_and_checks_mime() {
    use entwurf_core::{project::GeneratedImage, storage::ProjectPaths};
    let fixture = Images::start().await;
    let mut ws = Workspace::open(&fixture.folder).unwrap();
    for id in [&fixture.task, &fixture.plain] {
        let source = fixture.folder.join(format!("evidence-{id}.md"));
        fs::write(&source, "# Evidence\n\nA source statement.").unwrap();
        ws.import_sources(id, &[source], &entwurf_core::ingest::IngestOptions::standard())
            .unwrap();
    }
    let mut project = ws.project().clone();
    let now = project.updated_at;
    let outside = fixture.server.dir.path().join("outside.png");
    fs::write(&outside, PNG_B).unwrap();
    let record = |task: &str, bytes: &[u8], mime: &str, stored: String| GeneratedImage {
        id: format!("img-{task}"),
        run_id: format!("run-{task}"),
        task_id: task.to_owned(),
        base_version_id: project.task(task).unwrap().current_version.clone().unwrap(),
        prompt_sha256: "a".repeat(64),
        sha256: entwurf_core::ingest::hash_bytes(bytes),
        mime_type: mime.to_owned(),
        stored_path: stored,
        byte_len: bytes.len() as u64,
        width: 1,
        height: 1,
        created_at: now,
        origin: "chatgpt_ui".to_owned(),
    };
    project.generated_images = Some(vec![
        // stored_path points at a different, real file; only generated/<sha>
        // inside the project may ever be served.
        record(
            &fixture.task,
            &PNG_A,
            "image/png",
            outside.to_string_lossy().into_owned(),
        ),
        // Declared MIME must match the retained bytes.
        record(
            &fixture.plain,
            &PNG_B,
            "image/jpeg",
            "/nonexistent/ignored.png".to_owned(),
        ),
    ]);
    entwurf_core::storage::save_project(&ProjectPaths::new(fixture.folder.clone()), &project)
        .unwrap();
    fs::create_dir_all(fixture.folder.join("generated")).unwrap();
    fs::write(fixture.stored(&PNG_A), PNG_A).unwrap();
    fs::write(fixture.stored(&PNG_B), PNG_B).unwrap();

    let response = fixture.get(&fixture.task).send().await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.bytes().await.unwrap().as_ref(), PNG_A);
    assert_eq!(fs::read(&outside).unwrap(), PNG_B);
    rejected(fixture.get(&fixture.plain), StatusCode::FORBIDDEN).await;
}

#[test]
fn reissuing_invitation_preserves_existing_phones_and_disconnect_is_scoped() {
    let (first, mut devices) = Devices::start();
    let second = devices.rotate();
    assert_ne!(first, second);
    assert!(devices.pair(&first).is_none());
    let a = devices.pair(&second).unwrap();
    assert!(devices.pair(&second).is_none());
    let third = devices.rotate();
    assert!(devices.accepts(&a));
    let b = devices.pair(&third).unwrap();
    assert!(devices.accepts(&b));
    devices.disconnect(&a);
    assert!(!devices.accepts(&a));
    assert!(devices.accepts(&b));
}

#[test]
fn exhausted_invitation_can_be_rotated_without_locking_out_paired_devices() {
    let (code, mut devices) = Devices::start();
    let phone = devices.pair(&code).unwrap();
    let next = devices.rotate();
    for _ in 0..5 {
        assert!(devices.pair("000000").is_none());
    }
    assert!(devices.pair(&next).is_none());
    assert!(devices.accepts(&phone));
    let replacement = devices.rotate();
    let second = devices.pair(&replacement).unwrap();
    assert!(devices.accepts(&phone));
    assert!(devices.accepts(&second));
}
