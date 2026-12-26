//! The tabs that come back when the application opens again.
//!
//! `session.json` holds what was open, what was in each buffer, and the
//! fingerprint each file had when it was last seen. That last part is what
//! lets a restart tell “you had unsaved work” from “something else rewrote
//! this while you were away”, and `restore_session_path` is what reattaches
//! a document to its file so the watch can look at it at all.

use crate::document::{kind_from_path, DocumentKind, DocumentStat, NativeDocument};
use crate::locale::{parse_locale, t, Locale};
use crate::location::{
    location_display, normalize_path, register_normalized, write_atomic, DocumentRegistry,
    MAX_FILE_BYTES,
};
use crate::recent;
use crate::recent_menu::persist_recent;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;
use tauri_plugin_fs::FilePath;

const MAX_SESSION_BYTES: u64 = 25 * 1024 * 1024;

const SESSION_VERSION: u32 = 4;

/// Sessions written before the `attached` flag existed. Their paths were put
/// there by the app itself, so they are trusted as a whole; a session written
/// by this build carries the flag per document and only those are reattached.
const LEGACY_SESSION_VERSIONS: [u32; 2] = [2, 3];

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredDocument {
    id: String,
    name: String,
    path: Option<String>,
    content: String,
    dirty: bool,
    #[serde(default)]
    kind: Option<DocumentKind>,
    /// The file as it was when this session was written.
    ///
    /// This is what tells a buffer that differs from its file because the
    /// writer had unsaved work from one that differs because something else
    /// wrote the file while meditor was closed. Optional, so a session saved
    /// by an older build still loads; it comes back as "no line to compare
    /// against", and the first watch tick reads the file and decides.
    #[serde(default)]
    stat: Option<DocumentStat>,
    /// The backend saw this path through a live registry handle when the
    /// session was written, rather than taking the frontend's word for it.
    ///
    /// Only such a path may be reattached on restore. The registry exists so
    /// the web layer cannot name a file it was never given; a session that
    /// reattached any stored path would hand that boundary back — two IPC
    /// calls (`save_session` with a path and no handle, then `load_session`)
    /// would mint a read/write handle for any file on disk.
    #[serde(default)]
    attached: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredSession {
    #[serde(default = "default_session_version")]
    version: u32,
    docs: Vec<StoredDocument>,
    active_id: String,
    split: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionDocumentInput {
    id: String,
    name: String,
    path: Option<String>,
    content: String,
    dirty: bool,
    handle: Option<String>,
    #[serde(default)]
    kind: Option<DocumentKind>,
    #[serde(default)]
    stat: Option<DocumentStat>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInput {
    docs: Vec<SessionDocumentInput>,
    active_id: String,
    split: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRestore {
    docs: Vec<NativeDocument>,
    active_id: String,
    split: f64,
}

/// Tabs `load_session` found recorded as attached and could not reattach: a
/// drive not plugged in, a share out of reach. By id and path, with the
/// fingerprint the session held.
///
/// The next `save_session` gets no handle for them, and without this record it
/// wrote them as never attached, for good. Only `load_session` adds to it, so
/// nothing the frontend sends can turn a path of its choosing into one that is
/// reattached.
#[derive(Default)]
pub struct UnreachableDocuments(Mutex<HashMap<(String, String), Option<DocumentStat>>>);

fn default_session_version() -> u32 {
    0
}

fn session_file_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("session.json"))
}

/// The paths a restored session can offer the recent list.
///
/// Only the documents that came back attached to their file. A handle is
/// handed out by `restore_session_path` only when the path still resolves and
/// the content still matches the snapshot, so this reuses that test rather
/// than inventing a second one that could disagree with it — and it is what
/// keeps a moved file, a deleted one, and an Android `content://` URI that
/// never was a path out of a menu that promises to reopen things.
fn restorable_paths(docs: &[NativeDocument]) -> Vec<PathBuf> {
    docs.iter()
        .filter(|doc| doc.handle.is_some())
        .filter_map(|doc| doc.path.as_deref().map(PathBuf::from))
        .collect()
}

/// Reattach a session document to its native save handle whenever the path
/// still resolves to a regular file. A path that no longer resolves keeps its
/// display value and comes back with no handle, so the next save routes
/// through Save As rather than writing somewhere that is not there.
///
/// It used to reattach only when the file's bytes still matched the session
/// snapshot, and that was worse than it sounds. A file edited by anything else
/// while meditor was closed came back with its path but no handle: the tab
/// looked attached and was not, and the external-change watch skips a document
/// with no handle — so it was never watched again. Not for three seconds, not
/// for an hour, not after a restart, because the same comparison failed every
/// time. The only way out was to close the tab and open the file afresh.
///
/// The reason for it is sound and is now somebody else's job. It was written
/// to avoid silently overwriting an edit made behind the app's back; the watch
/// that arrived later does that properly, by reading the file and either
/// reloading a clean buffer or asking. Dropping the handle put the document
/// somewhere neither could help it.
///
/// Paths only, deliberately. A stored `content://` URI is not reattachable:
/// the picker grants access for the life of the process, so after a restart
/// the URI is a string the app is no longer allowed to open. It comes back as
/// a display value with no handle, which is the same "save routes through
/// Save As" behaviour a file that moved gets.
///
/// `attached` is the trust gate: only a path the backend itself recorded from
/// a live registry handle may become a handle again. A path the frontend
/// supplied without one is a display value and nothing more — otherwise
/// `save_session` + `load_session` would mint a read/write handle for any file
/// the web layer cared to name, which is exactly what the registry forbids.
fn restore_session_path(
    locale: Locale,
    registry: &DocumentRegistry,
    raw_path: Option<&str>,
    attached: bool,
) -> (Option<String>, Option<String>) {
    let Some(raw_path) = raw_path else {
        return (None, None);
    };
    let path = match normalize_path(locale, Path::new(raw_path)) {
        Ok(path) => path,
        Err(_) => return (Some(raw_path.to_owned()), None),
    };
    let path_string = path.to_string_lossy().into_owned();
    if !attached || !path.is_file() {
        return (Some(path_string), None);
    }
    let handle = register_normalized(locale, registry, FilePath::Path(path)).ok();
    (Some(path_string), handle)
}

#[tauri::command]
pub fn load_session(
    app: tauri::AppHandle,
    registry: tauri::State<'_, DocumentRegistry>,
    unreachable: tauri::State<'_, UnreachableDocuments>,
    locale: Option<String>,
) -> Result<Option<SessionRestore>, String> {
    let path = session_file_path(&app)?;
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let loc = parse_locale(locale);
    let Some(session) = restore_session(loc, &registry, &unreachable, &raw)? else {
        return Ok(None);
    };

    /*
     * The documents a restored session brings back belong in the recent list.
     * Until now nothing put them there: the list was only fed by the open
     * dialog, the command line and Save as, so someone who never uses the
     * dialog — because the session already reopens everything — had a menu
     * section that stayed empty forever.
     *
     * `handle.is_some()` is the test, and deliberately not a second one of
     * its own: `restore_session_path` hands back a handle only when the path
     * still resolves to a file. Anything else — moved, deleted, or an Android
     * `content://` URI that never was a path — is exactly what the list must
     * not offer.
     *
     * They go behind whatever is already remembered, so a restart never
     * reshuffles the menu under a habit.
     */
    let restored = restorable_paths(&session.docs);
    if !restored.is_empty() {
        if let Some(paths) = app.state::<recent::RecentFiles>().backfill(restored) {
            persist_recent(&app, loc, &paths);
        }
    }
    Ok(Some(session))
}

/// `session.json` turned back into tabs, or nothing where it holds none that
/// can be used.
fn restore_session(
    loc: Locale,
    registry: &DocumentRegistry,
    unreachable: &UnreachableDocuments,
    raw: &str,
) -> Result<Option<SessionRestore>, String> {
    if raw.len() as u64 > MAX_SESSION_BYTES {
        return Ok(None);
    }
    let stored: StoredSession = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    if stored.version != SESSION_VERSION && !LEGACY_SESSION_VERSIONS.contains(&stored.version)
        || stored.docs.is_empty()
    {
        return Ok(None);
    }
    let legacy = LEGACY_SESSION_VERSIONS.contains(&stored.version);
    let docs = stored
        .docs
        .into_iter()
        .map(|document| {
            let StoredDocument {
                id,
                name,
                path: raw_path,
                content,
                dirty,
                kind: raw_kind,
                stat,
                attached,
            } = document;
            let kind = raw_kind.unwrap_or_else(|| {
                raw_path
                    .as_deref()
                    .map(Path::new)
                    .map(kind_from_path)
                    .unwrap_or_default()
            });
            let trusted = attached || legacy;
            let (path, handle) = restore_session_path(loc, registry, raw_path.as_deref(), trusted);
            if trusted && handle.is_none() {
                if let (Some(path), Ok(mut record)) = (&path, unreachable.0.lock()) {
                    record.insert((id.clone(), path.clone()), stat.clone());
                }
            }
            NativeDocument {
                id,
                name,
                path,
                content,
                dirty,
                handle,
                kind,
                // The file as this session last saw it, handed back so the
                // watch can tell "the writer had unsaved work" from "something
                // else wrote this file while we were away".
                stat,
            }
        })
        .collect::<Vec<_>>();

    let active_id = if docs.iter().any(|doc| doc.id == stored.active_id) {
        stored.active_id
    } else {
        docs[0].id.clone()
    };
    Ok(Some(SessionRestore {
        docs,
        active_id,
        split: stored.split.clamp(20.0, 80.0),
    }))
}

/// The path a session stores, and whether the backend can vouch for it.
///
/// A live handle means the registry — not the frontend — names the file, so
/// the stored path is the backend's own and may be reattached on restore.
/// Without a handle the frontend's path is kept for display only: it is a
/// claim, not a grant, and `restore_session_path` must not turn it into one.
fn stored_path_and_origin(
    locale: Locale,
    registry: &DocumentRegistry,
    handle: Option<String>,
    frontend_path: &Option<String>,
) -> Result<(Option<String>, bool), String> {
    match handle {
        Some(handle) => {
            // Not `document_location`: this one answers with
            // `file.sessionUnavailable`, which is different text in every
            // locale and is pinned by `all_file_keys_translate`. Folding it
            // into the helper would change a message a reader sees.
            let location = registry
                .0
                .lock()
                .map_err(|_| t(locale, "file.registryLock"))?
                .get(&handle)
                .cloned()
                .ok_or_else(|| t(locale, "file.sessionUnavailable"))?;
            Ok((Some(location_display(&location)), true))
        }
        None => Ok((frontend_path.clone(), false)),
    }
}

#[tauri::command]
pub fn save_session(
    app: tauri::AppHandle,
    input: SessionInput,
    registry: tauri::State<'_, DocumentRegistry>,
    unreachable: tauri::State<'_, UnreachableDocuments>,
    locale: Option<String>,
) -> Result<(), String> {
    let loc = parse_locale(locale);
    let Some(content) = session_content(loc, &registry, &unreachable, input)? else {
        return Ok(());
    };
    let path = session_file_path(&app)?;
    write_atomic(loc, &path, &content)
}

/// What `session.json` is to hold, or nothing where there is nothing to keep.
fn session_content(
    loc: Locale,
    registry: &DocumentRegistry,
    unreachable: &UnreachableDocuments,
    input: SessionInput,
) -> Result<Option<String>, String> {
    if input.docs.is_empty() {
        return Ok(None);
    }
    let active_id = if input.docs.iter().any(|doc| doc.id == input.active_id) {
        input.active_id
    } else {
        input.docs[0].id.clone()
    };
    let mut docs = Vec::with_capacity(input.docs.len());
    for document in input.docs {
        if document.content.len() as u64 > MAX_FILE_BYTES {
            return Err(t(loc, "file.docTooLarge"));
        }
        let document_path = document.path.clone();
        let (path, mut attached) =
            stored_path_and_origin(loc, registry, document.handle, &document_path)?;
        let mut stat = document.stat;
        // A tab with no handle may still be one this backend could not reach.
        // The frontend sends no fingerprint for it, so the one loaded is kept.
        if let (false, Some(path), Ok(record)) = (attached, &path, unreachable.0.lock()) {
            if let Some(loaded) = record.get(&(document.id.clone(), path.clone())) {
                attached = true;
                stat = loaded.clone();
            }
        }
        docs.push(StoredDocument {
            id: document.id,
            name: document.name,
            path,
            attached,
            content: document.content,
            dirty: document.dirty,
            kind: Some(document.kind.unwrap_or_else(|| {
                document_path
                    .as_deref()
                    .map(Path::new)
                    .map(kind_from_path)
                    .unwrap_or_default()
            })),
            // Whatever the frontend last saw of the file. It is the frontend's
            // to keep — the watch is there — so it travels through rather than
            // being taken again here, which would record the file as it is at
            // shutdown instead of as the buffer knew it.
            stat,
        });
    }
    let stored = StoredSession {
        version: SESSION_VERSION,
        docs,
        active_id,
        split: input.split.clamp(20.0, 80.0),
    };
    let content = serde_json::to_string(&stored).map_err(|e| e.to_string())?;
    if content.len() as u64 > MAX_SESSION_BYTES {
        return Err(t(loc, "file.sessionTooLarge"));
    }
    Ok(Some(content))
}

#[cfg(test)]
mod tests;
