use super::*;
use entwurf_core::workspace::Workspace;
use reqwest::{Client, RequestBuilder};
use std::{
    fs,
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
        let (code, app) = router(addr.port(), projects);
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
