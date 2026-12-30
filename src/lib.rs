use anyhow::{Result, ensure};
use std::{
    env, fs,
    io::Read,
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::PathBuf,
};

pub const VERSION: u64 = 1;
pub mod gateway;
pub mod host;
pub mod profiles;
pub const ALERTS_HELPER: &str = "Contents/Helpers/Hermes ADE Alerts.app/Contents/MacOS/alerts";

// Both the mobile service and the desktop ship a complete UI. Each serves
// its own assets, even while another build owns the live sessions.
pub fn ui<S: Clone + Send + Sync + 'static>() -> axum::Router<S> {
    use axum::{Router, response::Html, routing::get};
    Router::new()
        .route("/",get(||async{([("content-security-policy","default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data:; frame-src https: http:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"),("referrer-policy","no-referrer"),("cache-control","no-store")],Html(include_str!("../ui/index.html")))}))
        .route("/app.js",get(||async{([("content-type","text/javascript"),("cache-control","no-store")],include_str!("../dist/app.js"))}))
        .route("/app.css",get(||async{([("content-type","text/css"),("cache-control","no-store")],include_str!("../dist/app.css"))}))
        .route("/hermes.svg",get(||async{([("content-type","image/svg+xml")],include_str!("../ui/hermes.svg"))}))
        .route("/manifest.webmanifest",get(||async{([("content-type","application/manifest+json"),("cache-control","no-cache")],include_str!("../ui/manifest.webmanifest"))}))
        .route("/sw.js",get(||async{([("content-type","text/javascript"),("cache-control","no-cache")],include_str!("../ui/sw.js"))}))
        .route("/icon-192.png",get(||async{([("content-type","image/png")],include_bytes!("../ui/icon-192.png").as_slice())}))
        .route("/icon-512.png",get(||async{([("content-type","image/png")],include_bytes!("../ui/icon-512.png").as_slice())}))
        .route("/apple-touch-icon.png",get(||async{([("content-type","image/png")],include_bytes!("../ui/apple-touch-icon.png").as_slice())}))
        .route("/symbols.woff2",get(||async{([("content-type","font/woff2")],include_bytes!("../ui/SymbolsNerdFontMono-Regular.woff2").as_slice())}))
}

pub fn service_build() -> Result<String> {
    use std::os::unix::fs::MetadataExt;
    let file = fs::metadata(env::current_exe()?.with_file_name("hermes-aded"))?;
    Ok(format!(
        "{}:{}:{}:{}",
        file.dev(),
        file.ino(),
        file.mtime(),
        file.mtime_nsec()
    ))
}

pub fn home() -> Result<PathBuf> {
    let dir = match env::var_os("ADE_HOME") {
        Some(path) => PathBuf::from(path),
        None => PathBuf::from(env::var("HOME")?).join(".hermes-ade"),
    };
    fs::DirBuilder::new()
        .mode(0o700)
        .recursive(true)
        .create(&dir)?;
    let meta = dir.symlink_metadata()?;
    ensure!(
        meta.is_dir() && meta.permissions().mode() & 0o077 == 0,
        "ADE_HOME must be a private directory (0700)"
    );
    Ok(dir)
}

pub fn id() -> String {
    let mut bytes = [0; 24];
    fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut bytes))
        .expect("OS randomness");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn port() -> Result<u16> {
    Ok(env::var("ADE_PORT")
        .unwrap_or_else(|_| "47838".into())
        .parse()?)
}

pub fn path() -> String {
    format!(
        "{}:{}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
        env::var("PATH").unwrap_or_default(),
        env::var("HOME").unwrap_or_default()
    )
}
