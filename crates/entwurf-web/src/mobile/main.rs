//! Isolated mobile endpoint. Does not initialize the WebUI or automation runtime.
mod projects;
mod session;

use axum::{
    extract::{DefaultBodyLimit, Path, Request, State},
    http::{header, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use projects::Projects;
use serde::Deserialize;
use serde_json::{json, Value};
use session::Devices;
#[cfg(test)]
use session::Session;
use std::{net::Ipv4Addr, path::PathBuf, sync::Arc};
use tokio::{net::TcpListener, sync::Mutex};

#[derive(Clone)]
struct Gateway {
    port: u16,
    session: Arc<Mutex<Devices>>,
    projects: Arc<Mutex<Projects>>,
}

type Reply = Result<Json<Value>, StatusCode>;

impl Gateway {
    // Serialize the entire open / change / persist cycle, even if a client
    // disconnects before spawn_blocking returns.
    async fn run(
        self,
        operation: impl FnOnce(&mut Projects) -> Result<Value, StatusCode> + Send + 'static,
    ) -> Reply {
        let mut projects = self.projects.lock_owned().await;
        tokio::task::spawn_blocking(move || operation(&mut projects))
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .map(Json)
    }
}

async fn guard(State(gateway): State<Gateway>, req: Request, next: Next) -> Response {
    let headers = req.headers();
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let port = gateway.port;
    let allowed =
        entwurf_web::access::permitted_host(host, port) || host == format!("10.0.2.2:{port}");
    if !allowed || headers.contains_key(header::ORIGIN) || req.uri().query().is_some() {
        return StatusCode::FORBIDDEN.into_response();
    }
    if req.uri().path() != "/v1/pair" {
        let token = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .unwrap_or_default();
        if !gateway.session.lock().await.accepts(token) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
    }
    let mut response = next.run(req).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pair {
    code: String,
}

async fn pair(State(gateway): State<Gateway>, Json(input): Json<Pair>) -> Reply {
    let token = gateway
        .session
        .lock()
        .await
        .pair(&input.code)
        .ok_or(StatusCode::UNAUTHORIZED)?;
    Ok(Json(
        json!({"token":token, "expiresIn":session::SESSION_TTL.as_secs()}),
    ))
}

async fn disconnect(State(gateway): State<Gateway>, headers: axum::http::HeaderMap) -> StatusCode {
    if let Some(token) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
    {
        gateway.session.lock().await.disconnect(token);
    }
    StatusCode::NO_CONTENT
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateProject {
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateTask {
    title: String,
    chapter: Option<String>,
}

async fn list(State(gateway): State<Gateway>) -> Reply {
    gateway.run(Projects::list).await
}

async fn create(State(gateway): State<Gateway>, Json(input): Json<CreateProject>) -> Reply {
    gateway.run(move |p| p.create(&input.name)).await
}

async fn project(State(gateway): State<Gateway>, Path(key): Path<String>) -> Reply {
    gateway.run(move |p| p.project(&key)).await
}

async fn create_task(
    State(gateway): State<Gateway>,
    Path(key): Path<String>,
    Json(input): Json<CreateTask>,
) -> Reply {
    gateway
        .run(move |p| p.create_task(&key, &input.title, input.chapter.as_deref()))
        .await
}

async fn task(State(gateway): State<Gateway>, Path((key, id)): Path<(String, String)>) -> Reply {
    gateway.run(move |p| p.task(&key, &id)).await
}

// Raw bytes of the task's latest retained illustration, behind the same guard.
async fn task_image(
    State(gateway): State<Gateway>,
    Path((key, id)): Path<(String, String)>,
) -> Response {
    let projects = gateway.projects.clone().lock_owned().await;
    match tokio::task::spawn_blocking(move || projects.task_image(&key, &id)).await {
        Ok(Ok((mime, bytes))) => (
            [
                (header::CONTENT_TYPE, mime),
                (
                    header::HeaderName::from_static("x-content-type-options"),
                    "nosniff".to_owned(),
                ),
            ],
            bytes,
        )
            .into_response(),
        Ok(Err(status)) => status.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

fn router(port: u16, projects: Projects) -> (String, Router, Arc<Mutex<Devices>>) {
    let (code, session) = Devices::start();
    let session = Arc::new(Mutex::new(session));
    let gateway = Gateway {
        port,
        session: Arc::clone(&session),
        projects: Arc::new(Mutex::new(projects)),
    };
    let router = Router::new()
        .route("/v1/pair", post(pair))
        .route("/v1/session", delete(disconnect))
        .route("/v1/projects", get(list).post(create))
        .route("/v1/projects/{key}", get(project))
        .route("/v1/projects/{key}/tasks", post(create_task))
        .route("/v1/projects/{key}/tasks/{id}", get(task))
        .route("/v1/projects/{key}/tasks/{id}/image", get(task_image))
        .layer(DefaultBodyLimit::max(4096))
        .layer(middleware::from_fn_with_state(gateway.clone(), guard))
        .with_state(gateway);
    (code, router, session)
}

fn announce(code: &str) {
    use std::time::{SystemTime, UNIX_EPOCH};
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    println!(
        "Pairing code: {code} (expires in {} seconds) expires_at={}",
        session::CODE_TTL.as_secs(),
        (now + session::CODE_TTL).as_secs()
    );
}

// Only the private local launcher holds stdin. No mobile route can rotate
// an invitation, and no phone can request another phone's token.
fn listen_for_invites(devices: Arc<Mutex<Devices>>) {
    use std::io::BufRead;
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if line == "pair" {
                let code = devices.blocking_lock().rotate();
                announce(&code);
            }
        }
    });
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let mut root = None;
    let mut pairing_stdin = false;
    let mut port: u16 = 48124;
    while let Some(flag) = args.next() {
        match flag.as_str() {
            "--pairing-stdin" => pairing_stdin = true,
            "--root" => {
                root = Some(PathBuf::from(
                    args.next().ok_or("--root needs a directory")?,
                ))
            }
            "--port" => port = args.next().ok_or("--port needs a number")?.parse()?,
            "--help" | "-h" => {
                println!("entwurf-mobile --root DIR [--port 48124] [--pairing-stdin]");
                return Ok(());
            }
            _ => return Err("expected --root DIR [--port 48124]".into()),
        }
    }

    let root = root
        .filter(|path| !path.as_os_str().is_empty())
        .ok_or("--root DIR is required")?;
    let projects = Projects::new(root)?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
    let addr = listener.local_addr()?;
    let (code, router, devices) = router(addr.port(), projects);
    println!("Gateway: http://{addr}");
    announce(&code);
    drop(code);
    if pairing_stdin {
        listen_for_invites(devices);
    }
    axum::serve(listener, router)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests;
