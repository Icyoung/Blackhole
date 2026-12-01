use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs, io,
    path::{Component, Path, PathBuf},
};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Folder {
    pub root: String,
    pub path: Vec<String>,
}

#[derive(Deserialize)]
struct Bookmarks {
    bookmarks: Vec<Bookmark>,
}

#[derive(Deserialize)]
struct Bookmark {
    path: String,
}

fn bookmarks(data_dir: &Path) -> io::Result<Vec<Bookmark>> {
    match fs::read(data_dir.join("folder_bookmarks.json")) {
        Ok(bytes) => Ok(serde_json::from_slice::<Bookmarks>(&bytes)?.bookmarks),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error),
    }
}

fn is_directory(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|entry| entry.is_dir())
}

fn invalid_folder() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "Folder is no longer available or authorized.",
    )
}

impl Folder {
    pub async fn working_directory(&self, data_dir: &Path) -> Option<String> {
        let folder = self.clone();
        let data_dir = data_dir.to_owned();
        tokio::task::spawn_blocking(move || {
            folder
                .resolve(&data_dir)
                .ok()?
                .into_os_string()
                .into_string()
                .ok()
        })
        .await
        .ok()
        .flatten()
    }

    fn resolve(&self, data_dir: &Path) -> io::Result<PathBuf> {
        let root = Path::new(&self.root);
        if !root.is_absolute()
            || !bookmarks(data_dir)?
                .iter()
                .any(|entry| entry.path == self.root)
            || !is_directory(root)
        {
            return Err(invalid_folder());
        }
        let root = root.canonicalize()?;
        let mut path = root.clone();
        for name in &self.path {
            let mut components = Path::new(name).components();
            if !matches!(components.next(), Some(Component::Normal(part)) if part == name.as_str())
                || components.next().is_some()
            {
                return Err(invalid_folder());
            }
            path.push(name);
            if !is_directory(&path) {
                return Err(invalid_folder());
            }
        }
        let path = path.canonicalize()?;
        if !path.starts_with(root) {
            return Err(invalid_folder());
        }
        Ok(path)
    }
}

fn list(data_dir: &Path, folder: Option<Folder>) -> io::Result<Vec<Value>> {
    if let Some(folder) = folder {
        let mut names: Vec<_> = fs::read_dir(folder.resolve(data_dir)?)?
            .filter_map(Result::ok)
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
            .filter_map(|entry| entry.file_name().into_string().ok())
            .collect();
        names.sort_unstable();
        return Ok(names
            .into_iter()
            .map(|name| json!({"name": name}))
            .collect());
    }
    let mut entries = bookmarks(data_dir)?;
    entries.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    entries.dedup_by(|a, b| a.path == b.path);
    Ok(entries
        .into_iter()
        .filter_map(|entry| {
            let path = Path::new(&entry.path);
            if !path.is_absolute() || !is_directory(path) {
                return None;
            }
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(&entry.path);
            Some(json!({"name": name, "root": entry.path}))
        })
        .collect())
}

pub async fn reply(data_dir: PathBuf, request: &Value) -> Value {
    let request_id = request.get("requestId").and_then(Value::as_str);
    let folder = request
        .get("folder")
        .cloned()
        .map(serde_json::from_value)
        .transpose();
    let result = match folder {
        Ok(folder) => tokio::task::spawn_blocking(move || list(&data_dir, folder))
            .await
            .ok()
            .and_then(Result::ok),
        Err(_) => None,
    };
    match result {
        Some(entries) => {
            json!({"type": "folder_tree", "requestId": request_id, "entries": entries})
        }
        None => json!({
            "type": "folder_tree",
            "requestId": request_id,
            "error": "Horizon could not open this folder."
        }),
    }
}
