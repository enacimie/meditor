use super::*;
// The registry is built by hand here, which is the one place outside
// `location.rs` that needs its innards.
use std::collections::HashMap;
use std::sync::Mutex;

/// A document as the session restore builds them, with only the two
/// fields `restorable_paths` reads spelled out.
fn restored_doc(path: Option<&str>, handle: Option<&str>) -> NativeDocument {
    NativeDocument {
        id: "1".into(),
        name: "document.md".into(),
        path: path.map(str::to_owned),
        content: String::new(),
        dirty: false,
        handle: handle.map(str::to_owned),
        kind: DocumentKind::Markdown,
        stat: None,
    }
}

#[test]
fn only_a_document_still_attached_to_its_file_is_worth_remembering() {
    // A restored tab whose file moved, changed or was deleted comes back
    // without a handle. Offering it in a menu that promises to reopen
    // things is offering a door that does not open.
    let docs = [
        restored_doc(Some("/work/attached.md"), Some("h1")),
        restored_doc(Some("/work/moved.md"), None),
        restored_doc(None, None),
    ];
    assert_eq!(
        restorable_paths(&docs),
        [PathBuf::from("/work/attached.md")],
    );
}

#[test]
fn a_document_with_no_path_is_not_remembered_even_with_a_handle() {
    // Belt and braces: a handle without a path cannot name a file, and
    // unwrapping one would be the bug this asserts against.
    let docs = [restored_doc(None, Some("h1"))];
    assert!(restorable_paths(&docs).is_empty());
}

#[test]
fn a_session_carries_the_file_fingerprint_both_ways() {
    /*
     * The join between the two halves of the fix.
     *
     * Reattaching the file is what lets the watch see it at all; the
     * fingerprint is what lets the watch tell "the writer had unsaved
     * work" from "something else wrote this while we were away". The
     * second only works if it survives the session file, and nothing else
     * here would notice if it stopped.
     */
    let stat = DocumentStat {
        modified_ms: Some(1_726_000_000_000),
        size: Some(4096),
    };
    let stored = StoredSession {
        version: default_session_version(),
        docs: vec![StoredDocument {
            id: "1".into(),
            name: "document.md".into(),
            path: Some("/tmp/document.md".into()),
            content: "hello".into(),
            dirty: true,
            kind: Some(DocumentKind::Markdown),
            stat: Some(stat.clone()),
            attached: true,
        }],
        active_id: "1".into(),
        split: 50.0,
    };

    let json = serde_json::to_string(&stored).unwrap();
    let back: StoredSession = serde_json::from_str(&json).unwrap();
    assert_eq!(back.docs[0].stat, Some(stat));

    // And a session written by a build that kept none still loads, with
    // nothing to compare against rather than a refusal.
    let older = r#"{"version":1,"docs":[{"id":"1","name":"d.md","path":null,
        "content":"hello","dirty":false}],"activeId":"1","split":50.0}"#;
    let older: StoredSession = serde_json::from_str(older).unwrap();
    assert_eq!(older.docs[0].stat, None);
}

#[test]
fn restores_a_handle_for_a_file_that_is_there_however_it_changed() {
    let root = std::env::temp_dir().join(format!("meditor-session-test-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("document.md");
    std::fs::write(&path, "same").unwrap();
    let registry = DocumentRegistry(Mutex::new(HashMap::new()));

    let (restored_path, handle) = restore_session_path(Locale::En, &registry, path.to_str(), true);
    // `normalize_path` canonicalizes existing files, which resolves
    // symlinks (macOS /var → /private/var) and Windows `\\?\` prefixes.
    let expected = std::fs::canonicalize(&path).unwrap();
    assert_eq!(restored_path, Some(expected.to_string_lossy().into_owned()));
    assert!(handle.is_some());

    /*
     * The assertion that used to say the opposite, and is the whole of
     * this change.
     *
     * A file edited by something else while meditor was closed came back
     * with its path and no handle — and the external-change watch skips a
     * document that has none, so it was never watched again. Not after
     * three seconds, not after a restart, because the comparison that
     * dropped the handle failed identically every time. Reattaching is
     * what lets the watch see the file and either reload it or ask.
     */
    std::fs::write(&path, "changed by somebody else").unwrap();
    let (_, changed_handle) = restore_session_path(Locale::En, &registry, path.to_str(), true);
    assert!(
        changed_handle.is_some(),
        "a file that is still there is still ours to watch"
    );

    // Gone is a different thing: there is nothing to attach to, and the
    // next save has to ask where to put it.
    std::fs::remove_file(&path).unwrap();
    let (gone_path, gone_handle) = restore_session_path(Locale::En, &registry, path.to_str(), true);
    assert!(
        gone_handle.is_none(),
        "a file that is gone cannot be saved to"
    );
    assert!(gone_path.is_some(), "but its name is still worth showing");

    // A directory is not a document either, however well it resolves.
    let (_, dir_handle) = restore_session_path(Locale::En, &registry, root.to_str(), true);
    assert!(
        dir_handle.is_none(),
        "a directory is not a file to reattach"
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn a_path_the_frontend_named_without_a_handle_never_becomes_one() {
    /*
     * The attack this gate exists to stop: `save_session` with a path and
     * no handle, then `load_session`, used to mint a registry handle for
     * any file on disk — read it with `read_document`, overwrite it with
     * `save_document`, no dialog anywhere. The registry's whole purpose is
     * that the web layer cannot name a file it was never given, and a
     * session that reattached unvouched paths handed that boundary back.
     */
    let root = std::env::temp_dir().join(format!("meditor-session-attack-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    let secret = root.join("id_rsa");
    std::fs::write(&secret, "private").unwrap();
    let registry = DocumentRegistry(Mutex::new(HashMap::new()));

    let (path, handle) = restore_session_path(Locale::En, &registry, secret.to_str(), false);
    assert!(handle.is_none(), "a claim is not a grant");
    assert!(path.is_some(), "but the name is still worth showing");
    assert!(
        registry.0.lock().unwrap().is_empty(),
        "nothing was registered behind the gate"
    );

    // The same path, vouched for by the backend, does reattach: the gate
    // distinguishes the origin, not the file.
    let (_, vouched) = restore_session_path(Locale::En, &registry, secret.to_str(), true);
    assert!(vouched.is_some());

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn only_a_live_registry_handle_vouches_for_a_stored_path() {
    let registry = DocumentRegistry(Mutex::new(HashMap::new()));
    let handle = register_normalized(
        Locale::En,
        &registry,
        FilePath::Path(PathBuf::from("/work/document.md")),
    )
    .unwrap();

    // With the handle, the stored path is the registry's own — not the
    // frontend's, which could differ — and it is vouched for.
    let (path, attached) = stored_path_and_origin(
        Locale::En,
        &registry,
        Some(handle),
        &Some("/elsewhere/claim.md".into()),
    )
    .unwrap();
    assert_eq!(path, Some("/work/document.md".into()));
    assert!(attached);

    // Without one, the frontend's path travels as display only.
    let (path, attached) =
        stored_path_and_origin(Locale::En, &registry, None, &Some("/any/claim.md".into())).unwrap();
    assert_eq!(path, Some("/any/claim.md".into()));
    assert!(!attached);

    // A handle the registry does not know is an error, not a stored path.
    assert!(stored_path_and_origin(
        Locale::En,
        &registry,
        Some("h-unknown".into()),
        &Some("/any/claim.md".into()),
    )
    .is_err());
}

#[test]
fn a_session_without_the_flag_loads_with_it_false() {
    // Version 4 documents written without the field (none are, but serde
    // must not refuse one) default to unvouched — the safe direction.
    let raw = r#"{"version":4,"docs":[{"id":"1","name":"d.md",
        "path":"/tmp/d.md","content":"x","dirty":false}],
        "activeId":"1","split":50.0}"#;
    let stored: StoredSession = serde_json::from_str(raw).unwrap();
    assert!(!stored.docs[0].attached);
}

/// A folder of this test's own, gone when it is dropped.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("meditor-{name}-test-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        // As the backend would have stored it.
        Self(std::fs::canonicalize(root).unwrap())
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

const STAT: &str = r#"{"modifiedMs":1000,"size":5}"#;

/// A `session.json` holding one tab on `path`.
fn session_json(version: u32, path: &Path, attached: Option<bool>) -> String {
    let attached = attached.map_or(String::new(), |flag| format!(r#""attached":{flag},"#));
    format!(
        r#"{{"version":{version},"docs":[{{"id":"d1","name":"d.md","path":{},
        "content":"x","dirty":true,{attached}"stat":{STAT}}}],
        "activeId":"d1","split":50.0}}"#,
        serde_json::to_string(&path.to_string_lossy()).unwrap(),
    )
}

/// What the frontend sends for a tab with no handle.
fn claim(id: &str, path: &str) -> SessionInput {
    serde_json::from_value(serde_json::json!({
        "docs": [{
            "id": id, "name": "d.md", "path": path, "content": "x",
            "dirty": true, "handle": null, "stat": null,
            // Not a field the frontend has: serde drops it.
            "attached": true,
        }],
        "activeId": id,
        "split": 50.0,
    }))
    .unwrap()
}

fn saved(unreachable: &UnreachableDocuments, input: SessionInput) -> StoredDocument {
    let content = session_content(Locale::En, &empty_registry(), unreachable, input)
        .unwrap()
        .unwrap();
    let mut stored: StoredSession = serde_json::from_str(&content).unwrap();
    stored.docs.remove(0)
}

fn loaded(registry: &DocumentRegistry, raw: &str) -> NativeDocument {
    loaded_noting(registry, &UnreachableDocuments::default(), raw)
}

fn loaded_noting(
    registry: &DocumentRegistry,
    unreachable: &UnreachableDocuments,
    raw: &str,
) -> NativeDocument {
    let mut session = restore_session(Locale::En, registry, unreachable, raw)
        .unwrap()
        .unwrap();
    session.docs.remove(0)
}

fn empty_registry() -> DocumentRegistry {
    DocumentRegistry(Mutex::new(HashMap::new()))
}

#[test]
fn loading_reattaches_only_what_the_session_records_as_attached() {
    let root = Scratch::new("load-session");
    let path = root.0.join("d.md");
    std::fs::write(&path, "x").unwrap();
    let registry = empty_registry();

    let claimed = loaded(
        &registry,
        &session_json(SESSION_VERSION, &path, Some(false)),
    );
    assert!(claimed.handle.is_none());
    let unflagged = loaded(&registry, &session_json(SESSION_VERSION, &path, None));
    assert!(unflagged.handle.is_none());
    assert!(registry.0.lock().unwrap().is_empty());

    let attached = loaded(&registry, &session_json(SESSION_VERSION, &path, Some(true)));
    assert!(attached.handle.is_some());
    // A session from before the flag existed is trusted as a whole.
    let legacy = loaded(&registry, &session_json(3, &path, None));
    assert!(legacy.handle.is_some());
}

#[test]
fn saving_never_takes_the_frontends_word_that_a_path_is_attached() {
    let stored = saved(
        &UnreachableDocuments::default(),
        claim("d1", "/any/claim.md"),
    );
    assert!(!stored.attached);
    assert_eq!(stored.path.as_deref(), Some("/any/claim.md"));
}

#[test]
fn a_tab_whose_drive_was_away_is_reattached_once_it_is_back() {
    let root = Scratch::new("unplugged");
    let drive = root.0.join("drive");
    let path = drive.join("d.md");
    let registry = empty_registry();
    let unreachable = UnreachableDocuments::default();

    let raw = session_json(SESSION_VERSION, &path, Some(true));
    let away = loaded_noting(&registry, &unreachable, &raw);
    assert!(away.handle.is_none());

    // The session is written again while the drive is still away.
    let away_path = away.path.as_deref().unwrap();
    let stored = saved(&unreachable, claim("d1", away_path));
    assert!(
        stored.attached,
        "the backend's own record still vouches for it"
    );
    // Vouched for that tab and that path, and for nothing next to it.
    assert!(!saved(&unreachable, claim("d2", away_path)).attached);
    assert!(!saved(&unreachable, claim("d1", "/any/claim.md")).attached);
    // With the fingerprint it had: the frontend sends none without a handle,
    // and the unsaved work must not come back as a change on disk.
    assert_eq!(stored.stat, Some(serde_json::from_str(STAT).unwrap()));

    std::fs::create_dir_all(&drive).unwrap();
    std::fs::write(&path, "x").unwrap();
    let raw = session_json(SESSION_VERSION, &path, Some(stored.attached));
    assert!(loaded(&registry, &raw).handle.is_some());
}
