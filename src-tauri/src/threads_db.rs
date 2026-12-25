//! Threads and their messages in SQLite (`threads.db` in the app data folder),
//! with full-text search over titles and message text.
//!
//! Rows belong to a `scope`: the deployment + workspace key the threads used to
//! have in localStorage. The UI sends only what changed (src/lib/threads.ts), so
//! a reply adds a row instead of rewriting the history.
//!
//! localStorage is imported once per scope. The import counts only after the
//! rows were read back and match; nothing is saved in a scope before that, so a
//! failed import or an unreadable file can't be followed by an empty list
//! written over good data.
//!
//! Vault values are swapped for `[secret:NAME]` before anything is written, as
//! they are for the agents.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Manager};

use crate::vault::{Redactor, Vault};

const SCHEMA_VERSION: i64 = 1;
/// Tool calls are stored but not searched: their text is raw JSON input.
const SCHEMA: &str = "
CREATE TABLE imports (scope TEXT PRIMARY KEY, source TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE threads (
  n INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL,
  created_at INTEGER NOT NULL, title TEXT, data TEXT NOT NULL,
  UNIQUE (scope, id));
CREATE TABLE messages (
  n INTEGER PRIMARY KEY, thread INTEGER NOT NULL, seq INTEGER NOT NULL,
  role TEXT NOT NULL, text TEXT, data TEXT NOT NULL,
  UNIQUE (thread, seq));
CREATE VIRTUAL TABLE threads_fts USING fts5(title, content='threads', content_rowid='n', prefix='2 3');
CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='n', prefix='2 3');
CREATE TRIGGER threads_ai AFTER INSERT ON threads BEGIN
  INSERT INTO threads_fts(rowid, title) VALUES (new.n, new.title); END;
CREATE TRIGGER threads_ad AFTER DELETE ON threads BEGIN
  INSERT INTO threads_fts(threads_fts, rowid, title) VALUES ('delete', old.n, old.title); END;
CREATE TRIGGER threads_au AFTER UPDATE ON threads WHEN old.title IS NOT new.title BEGIN
  INSERT INTO threads_fts(threads_fts, rowid, title) VALUES ('delete', old.n, old.title);
  INSERT INTO threads_fts(rowid, title) VALUES (new.n, new.title); END;
CREATE TRIGGER messages_ai AFTER INSERT ON messages WHEN new.role <> 'tool' BEGIN
  INSERT INTO messages_fts(rowid, text) VALUES (new.n, new.text); END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages WHEN old.role <> 'tool' BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.n, old.text); END;
CREATE TRIGGER messages_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) SELECT 'delete', old.n, old.text WHERE old.role <> 'tool';
  INSERT INTO messages_fts(rowid, text) SELECT new.n, new.text WHERE new.role <> 'tool'; END;
";

const MAX_HITS: usize = 50;
/// Matching messages looked at per search: one long thread can hold thousands.
const MAX_SCAN: usize = 5000;
/// Words of a query that count; a pasted page is not a search.
const MAX_WORDS: usize = 16;

type R<T> = Result<T, String>;

fn e(err: rusqlite::Error) -> String {
    err.to_string()
}

/// What changed in one thread: its fields, how many messages it has now, and
/// the messages that are new or different.
#[derive(Deserialize)]
struct Change {
    thread: Value,
    count: i64,
    messages: Vec<(i64, Value)>,
}

#[derive(Deserialize)]
struct Batch {
    threads: Vec<Change>,
    /// Deleting is always explicit: a thread missing from `threads` stays.
    removed: Vec<String>,
}

#[derive(Serialize)]
pub struct Loaded {
    /// false: localStorage hasn't been imported into this scope yet
    imported: bool,
    threads: Vec<Value>,
}

/// Matches are wrapped in U+0002 … U+0003.
#[derive(Debug, Serialize)]
pub struct Hit {
    id: String,
    title: String,
    snippet: Option<String>,
}

/// Where a thread works and whose it is, as saved.
pub(crate) struct Whereabouts {
    pub cwd: Option<String>,
    pub runner: Option<String>,
    pub owner: Option<String>,
}

struct Db {
    conn: Connection,
}

/// Each word a quoted prefix, all of them required: `"сме"* "план"*`. Quoted,
/// FTS5 syntax (`AND`, `*`, `-`, `:`, quotes) is only text. None: nothing to look for.
fn fts_query(input: &str) -> Option<String> {
    let words: Vec<String> = input
        .split(|c: char| c.is_whitespace() || c.is_control())
        .filter(|w| w.chars().any(char::is_alphanumeric))
        .take(MAX_WORDS)
        .map(|w| format!("\"{}\"*", w.replace('"', "\"\"")))
        .collect();
    (!words.is_empty()).then(|| words.join(" "))
}

/// Takes a string field out of an object, for a column of its own.
fn take_str(obj: &mut Map<String, Value>, key: &str) -> Option<String> {
    match obj.remove(key) {
        Some(Value::String(s)) => Some(s),
        Some(other) => {
            obj.insert(key.into(), other);
            None
        }
        None => None,
    }
}

fn redact_field(v: &mut Value, key: &str, redactor: &Redactor) {
    if let Some(Value::String(s)) = v.get_mut(key) {
        *s = redactor.redact(s);
    }
}

fn redact_message(m: &mut Value, redactor: &Redactor) {
    redact_field(m, "text", redactor);
    redact_field(m, "result", redactor);
}

fn write_thread(conn: &Connection, scope: &str, change: Change, redactor: &Redactor) -> R<()> {
    let mut thread = change.thread;
    redact_field(&mut thread, "title", redactor);
    let Value::Object(mut thread) = thread else { return Err("a thread is not an object".into()) };
    thread.remove("messages");
    let id = thread.get("id").and_then(Value::as_str).filter(|id| !id.is_empty()).ok_or("a thread has no id")?.to_string();
    let created_at = thread.get("createdAt").and_then(Value::as_f64).unwrap_or(0.0) as i64;
    let title = take_str(&mut thread, "title");
    let n: i64 = conn
        .query_row(
            "INSERT INTO threads (scope, id, created_at, title, data) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (scope, id) DO UPDATE SET created_at = excluded.created_at, title = excluded.title, data = excluded.data
             RETURNING n",
            params![scope, id, created_at, title, Value::Object(thread).to_string()],
            |r| r.get(0),
        )
        .map_err(e)?;
    conn.execute("DELETE FROM messages WHERE thread = ?1 AND seq >= ?2", params![n, change.count]).map_err(e)?;
    let mut put = conn
        .prepare_cached(
            "INSERT INTO messages (thread, seq, role, text, data) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (thread, seq) DO UPDATE SET role = excluded.role, text = excluded.text, data = excluded.data",
        )
        .map_err(e)?;
    for (seq, mut message) in change.messages {
        redact_message(&mut message, redactor);
        let Value::Object(mut message) = message else { return Err("a message is not an object".into()) };
        let role = message.get("role").and_then(Value::as_str).unwrap_or("").to_string();
        let text = take_str(&mut message, "text");
        put.execute(params![n, seq, role, text, Value::Object(message).to_string()]).map_err(e)?;
    }
    // A gap means the UI and the file disagree on what was saved before.
    let stored: i64 = conn.query_row("SELECT count(*) FROM messages WHERE thread = ?1", [n], |r| r.get(0)).map_err(e)?;
    if stored != change.count {
        return Err(format!("thread {id}: {stored} of {} messages would be stored", change.count));
    }
    Ok(())
}

fn object(data: &str, key: &str, column: Option<String>) -> R<Map<String, Value>> {
    let mut obj: Map<String, Value> = serde_json::from_str(data).map_err(|err| format!("a stored row is damaged: {err}"))?;
    if let Some(v) = column {
        obj.insert(key.into(), Value::String(v));
    }
    Ok(obj)
}

/// A scope's threads, newest first, in the shape the UI keeps them in.
fn read_threads(conn: &Connection, scope: &str) -> R<Vec<Value>> {
    let mut messages: HashMap<i64, Vec<Value>> = HashMap::new();
    let mut stmt = conn
        .prepare("SELECT m.thread, m.text, m.data FROM messages m JOIN threads t ON t.n = m.thread WHERE t.scope = ?1 ORDER BY m.thread, m.seq")
        .map_err(e)?;
    let mut rows = stmt.query([scope]).map_err(e)?;
    while let Some(r) = rows.next().map_err(e)? {
        let data: String = r.get(2).map_err(e)?;
        let m = object(&data, "text", r.get(1).map_err(e)?)?;
        messages.entry(r.get(0).map_err(e)?).or_default().push(Value::Object(m));
    }
    let mut stmt = conn.prepare("SELECT n, title, data FROM threads WHERE scope = ?1 ORDER BY created_at DESC, n DESC").map_err(e)?;
    let mut rows = stmt.query([scope]).map_err(e)?;
    let mut out = Vec::new();
    while let Some(r) = rows.next().map_err(e)? {
        let data: String = r.get(2).map_err(e)?;
        let mut t = object(&data, "title", r.get(1).map_err(e)?)?;
        let n: i64 = r.get(0).map_err(e)?;
        t.insert("messages".into(), Value::Array(messages.remove(&n).unwrap_or_default()));
        out.push(Value::Object(t));
    }
    Ok(out)
}

fn by_id(threads: &[Value]) -> HashMap<&str, &Value> {
    threads.iter().filter_map(|t| Some((t["id"].as_str()?, t))).collect()
}

impl Db {
    fn open(path: &Path) -> R<Db> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|err| err.to_string())?;
        }
        // Created by us, so it is private from the start; SQLite gives the -wal
        // and -shm files the same mode.
        let mut opts = std::fs::OpenOptions::new();
        opts.append(true).create(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
        let file = opts.open(path).map_err(|err| err.to_string())?;
        #[cfg(unix)]
        file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600)).map_err(|err| err.to_string())?;
        drop(file);

        let mut conn = Connection::open(path).map_err(e)?;
        conn.busy_timeout(Duration::from_secs(5)).map_err(e)?;
        let _: String = conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0)).map_err(e)?;
        conn.execute_batch("PRAGMA synchronous = NORMAL").map_err(e)?;
        let check: String = conn.query_row("PRAGMA quick_check(1)", [], |r| r.get(0)).map_err(e)?;
        if check != "ok" {
            return Err(check);
        }
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).map_err(e)?;
        match version {
            0 => {
                let tx = conn.transaction().map_err(e)?;
                tx.execute_batch(SCHEMA).map_err(e)?;
                tx.pragma_update(None, "user_version", SCHEMA_VERSION).map_err(e)?;
                tx.commit().map_err(e)?;
            }
            SCHEMA_VERSION => {}
            newer => return Err(format!("it has version {newer}, newer than this app knows; update AgentArea Desktop")),
        }
        Ok(Db { conn })
    }

    fn imported(&self, scope: &str) -> R<bool> {
        self.conn
            .query_row("SELECT 1 FROM imports WHERE scope = ?1", [scope], |_| Ok(()))
            .optional()
            .map(|r| r.is_some())
            .map_err(e)
    }

    fn load(&self, scope: &str) -> R<Loaded> {
        Ok(Loaded { imported: self.imported(scope)?, threads: read_threads(&self.conn, scope)? })
    }

    /// All or nothing: write the threads, read them back, compare, and only
    /// then mark the scope as imported. `source` is the localStorage key they
    /// came from: threads from before workspaces go to the first workspace only.
    fn import(&mut self, scope: &str, source: &str, mut threads: Vec<Value>, redactor: &Redactor) -> R<Vec<Value>> {
        if self.imported(scope)? {
            return read_threads(&self.conn, scope);
        }
        let tx = self.conn.transaction().map_err(e)?;
        let taken = tx.query_row("SELECT 1 FROM imports WHERE source = ?1", [source], |_| Ok(())).optional().map_err(e)?.is_some();
        if taken {
            threads.clear();
        }
        for t in &mut threads {
            redact_field(t, "title", redactor);
            if t.get("messages").is_none_or(Value::is_null) {
                t["messages"] = Value::Array(Vec::new());
            }
            t["messages"].as_array_mut().ok_or("a thread's messages are not a list")?.iter_mut().for_each(|m| redact_message(m, redactor));
        }
        // Oldest first, so that search (latest row first) finds recent threads first.
        for t in threads.iter().rev() {
            let messages: Vec<(i64, Value)> = t["messages"].as_array().into_iter().flatten().cloned().enumerate().map(|(i, m)| (i as i64, m)).collect();
            write_thread(&tx, scope, Change { thread: t.clone(), count: messages.len() as i64, messages }, redactor)?;
        }
        let stored = read_threads(&tx, scope)?;
        if stored.len() != threads.len() || by_id(&stored) != by_id(&threads) {
            return Err("the imported threads don't match the saved ones".into());
        }
        tx.execute(
            "INSERT INTO imports (scope, source, at) VALUES (?1, ?2, ?3)",
            params![scope, source, crate::vault::now_ms() as i64],
        )
        .map_err(e)?;
        tx.commit().map_err(e)?;
        Ok(stored)
    }

    fn save(&mut self, scope: &str, batch: Batch, redactor: &Redactor) -> R<()> {
        if !self.imported(scope)? {
            return Err("the saved threads were not loaded yet".into());
        }
        let tx = self.conn.transaction().map_err(e)?;
        for change in batch.threads {
            write_thread(&tx, scope, change, redactor)?;
        }
        for id in &batch.removed {
            tx.execute("DELETE FROM messages WHERE thread IN (SELECT n FROM threads WHERE scope = ?1 AND id = ?2)", params![scope, id]).map_err(e)?;
            tx.execute("DELETE FROM threads WHERE scope = ?1 AND id = ?2", params![scope, id]).map_err(e)?;
        }
        tx.commit().map_err(e)
    }

    /// In every scope: ids are unique, but a scope may hold a copy.
    fn whereabouts(&self, id: &str) -> R<Vec<Whereabouts>> {
        self.conn
            .prepare_cached("SELECT data ->> '$.cwd', data ->> '$.runner', data ->> '$.owner' FROM threads WHERE id = ?1")
            .map_err(e)?
            .query_map([id], |r| Ok(Whereabouts { cwd: r.get(0)?, runner: r.get(1)?, owner: r.get(2)? }))
            .map_err(e)?
            .collect::<Result<_, _>>()
            .map_err(e)
    }

    /// Every folder a saved thread works in.
    fn folders(&self) -> R<Vec<String>> {
        let mut stmt = self.conn.prepare_cached("SELECT DISTINCT data ->> '$.cwd' FROM threads WHERE data ->> '$.cwd' IS NOT NULL").map_err(e)?;
        let rows = stmt.query_map([], |r| r.get(0)).map_err(e)?;
        rows.collect::<Result<_, _>>().map_err(e)
    }

    /// Threads whose title matches, then those with a matching message, latest first.
    fn search(&self, scope: &str, input: &str) -> R<Vec<Hit>> {
        let Some(query) = fts_query(input) else { return Ok(Vec::new()) };
        let mut hits: Vec<Hit> = self
            .conn
            .prepare_cached(
                "SELECT t.id, highlight(threads_fts, 0, char(2), char(3)) FROM threads_fts JOIN threads t ON t.n = threads_fts.rowid
                 WHERE threads_fts MATCH ?1 AND t.scope = ?2 ORDER BY t.created_at DESC LIMIT ?3",
            )
            .map_err(e)?
            .query_map(params![query, scope, MAX_HITS as i64], |r| Ok(Hit { id: r.get(0)?, title: r.get(1)?, snippet: None }))
            .map_err(e)?
            .collect::<Result<_, _>>()
            .map_err(e)?;
        let mut at: HashMap<String, usize> = hits.iter().enumerate().map(|(i, h)| (h.id.clone(), i)).collect();

        let mut snippet = self
            .conn
            .prepare_cached("SELECT snippet(messages_fts, 0, char(2), char(3), '…', 14) FROM messages_fts WHERE messages_fts MATCH ?1 AND rowid = ?2")
            .map_err(e)?;
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT m.n, t.id, t.title FROM messages_fts JOIN messages m ON m.n = messages_fts.rowid JOIN threads t ON t.n = m.thread
                 WHERE messages_fts MATCH ?1 AND t.scope = ?2 ORDER BY messages_fts.rowid DESC LIMIT ?3",
            )
            .map_err(e)?;
        let mut rows = stmt.query(params![query, scope, MAX_SCAN as i64]).map_err(e)?;
        while let Some(r) = rows.next().map_err(e)? {
            let id: String = r.get(1).map_err(e)?;
            let i = match at.get(&id) {
                Some(&i) if hits[i].snippet.is_some() => continue,
                Some(&i) => i,
                None if hits.len() >= MAX_HITS => continue,
                None => {
                    at.insert(id.clone(), hits.len());
                    hits.push(Hit { id, title: r.get::<_, Option<String>>(2).map_err(e)?.unwrap_or_default(), snippet: None });
                    hits.len() - 1
                }
            };
            hits[i].snippet = Some(snippet.query_row(params![query, r.get::<_, i64>(0).map_err(e)?], |r| r.get(0)).map_err(e)?);
        }
        Ok(hits)
    }
}

/// The open database; opened on first use, so a failure can be retried.
#[derive(Clone, Default)]
pub struct Threads(Arc<Mutex<Option<Db>>>);

async fn with_db<T: Send + 'static>(app: AppHandle, f: impl FnOnce(&mut Db) -> R<T> + Send + 'static) -> R<T> {
    let slot = app.state::<Threads>().inner().clone();
    let path = app.path().app_data_dir().map_err(|err| err.to_string())?.join("threads.db");
    tauri::async_runtime::spawn_blocking(move || {
        let mut slot = slot.0.lock().map_err(|_| "threads lock poisoned")?;
        let mut db = match slot.take() {
            Some(db) => db,
            None => Db::open(&path).map_err(|err| format!("{}: {err}", path.display()))?,
        };
        let out = f(&mut db).map_err(|err| format!("{}: {err}", path.display()));
        // After an error the next call opens (and checks) the file afresh.
        if out.is_ok() {
            *slot = Some(db);
        }
        out
    })
    .await
    .map_err(|err| err.to_string())?
}

pub(crate) async fn folders(app: AppHandle) -> R<Vec<String>> {
    with_db(app, |db| db.folders()).await
}

pub(crate) async fn whereabouts(app: AppHandle, id: String) -> R<Vec<Whereabouts>> {
    with_db(app, move |db| db.whereabouts(&id)).await
}

/// A secret the keychain won't give us can't be recognised, so nothing is
/// written then (as in `start_turn`). An empty vault never asks the keychain.
fn redactor() -> R<Redactor> {
    let secrets = Vault::user()?.values()?;
    Ok(Redactor::new(secrets.iter().map(|(m, v)| (m.name.as_str(), v.as_str()))))
}

#[tauri::command]
pub async fn threads_load(app: AppHandle, scope: String) -> R<Loaded> {
    with_db(app, move |db| db.load(&scope)).await
}

/// `threads`: the localStorage list as JSON.
#[tauri::command]
pub async fn threads_import(app: AppHandle, scope: String, source: String, threads: String) -> R<Vec<Value>> {
    with_db(app, move |db| {
        let threads = serde_json::from_str(&threads).map_err(|err| format!("the saved list can't be read: {err}"))?;
        db.import(&scope, &source, threads, &redactor()?)
    })
    .await
}

#[tauri::command]
pub async fn threads_save(app: AppHandle, scope: String, batch: String) -> R<()> {
    with_db(app, move |db| db.save(&scope, serde_json::from_str(&batch).map_err(|err| err.to_string())?, &redactor()?)).await
}

#[tauri::command]
pub async fn threads_search(app: AppHandle, scope: String, query: String) -> R<Vec<Hit>> {
    with_db(app, move |db| db.search(&scope, &query)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;

    const S: &str = "aa.sessions:https://api.test:w1";

    fn temp() -> PathBuf {
        std::env::temp_dir().join(format!("aa-threads-{}", uuid::Uuid::new_v4().simple())).join("threads.db")
    }

    fn thread(id: &str, created_at: i64, title: &str, texts: &[&str]) -> Value {
        let messages: Vec<Value> = texts.iter().enumerate().map(|(i, t)| json!({ "id": format!("{id}-{i}"), "role": "user", "text": t })).collect();
        json!({ "id": id, "createdAt": created_at, "title": title, "runner": "claude", "cwd": null, "messages": messages })
    }

    fn none() -> Redactor {
        Redactor::default()
    }

    fn batch(v: Value) -> Batch {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn says_where_a_thread_works() {
        let mut db = Db::open(&temp()).unwrap();
        let mut t = thread("a1", 1, "x", &["hi"]);
        (t["cwd"], t["owner"]) = (json!("/work/план"), json!("ann"));
        db.import(S, S, vec![t, thread("b2", 2, "y", &[])], &none()).unwrap();
        let of = |id: &str| db.whereabouts(id).unwrap().into_iter().map(|w| (w.cwd, w.runner, w.owner)).collect::<Vec<_>>();
        let s = |v: &str| Some(v.to_string());
        assert_eq!(of("a1"), [(s("/work/план"), s("claude"), s("ann"))]);
        assert_eq!(of("b2"), [(None, s("claude"), None)]);
        assert_eq!(of("c3"), []);
        assert_eq!(db.folders().unwrap(), ["/work/план"]);
    }

    fn ids(hits: &[Hit]) -> Vec<&str> {
        hits.iter().map(|h| h.id.as_str()).collect()
    }

    #[test]
    fn a_thread_without_messages_does_not_stop_the_import() {
        let mut db = Db::open(&temp()).unwrap();
        let mut empty = thread("a", 1, "First", &[]);
        empty["messages"] = Value::Null;
        let got = db.import(S, S, vec![thread("b", 2, "Second", &["hi"]), empty], &none()).unwrap();
        assert_eq!((got.len(), &got[1]["messages"]), (2, &json!([])));
    }

    #[test]
    fn imports_once_and_survives_a_restart() {
        let path = temp();
        let mut db = Db::open(&path).unwrap();
        assert!(!db.load(S).unwrap().imported);
        let mut b = thread("b", 2, "Second", &["hi", "there"]);
        b["messages"][1] = json!({ "id": "x", "role": "tool", "tool": "Bash", "text": "{}", "callId": "c", "result": "ok\u{0}\n" });
        let list = vec![b, thread("a", 1, "First", &[])];
        assert_eq!(db.import(S, S, list.clone(), &none()).unwrap(), list);
        drop(db);

        let mut db = Db::open(&path).unwrap();
        let loaded = db.load(S).unwrap();
        assert!(loaded.imported);
        assert_eq!(loaded.threads, list);
        // a second import changes nothing
        assert_eq!(db.import(S, S, vec![thread("z", 9, "Old", &[])], &none()).unwrap(), list);
        #[cfg(unix)]
        for f in ["threads.db", "threads.db-wal"] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(path.with_file_name(f)).unwrap().permissions().mode() & 0o777, 0o600, "{f}");
        }
    }

    #[test]
    fn a_failed_import_leaves_nothing_and_blocks_saving() {
        let mut db = Db::open(&temp()).unwrap();
        assert!(db.import(S, S, vec![thread("a", 1, "Fine", &["x"]), json!({ "title": "no id" })], &none()).is_err());
        // the same id twice can't be read back as two threads
        assert!(db.import(S, S, vec![thread("a", 1, "One", &[]), thread("a", 1, "Two", &[])], &none()).is_err());
        let loaded = db.load(S).unwrap();
        assert!(!loaded.imported && loaded.threads.is_empty());
        assert!(db.save(S, batch(json!({ "threads": [], "removed": [] })), &none()).is_err());
        assert!(db.import(S, S, vec![thread("a", 1, "Fine", &["x"])], &none()).is_ok());
    }

    #[test]
    fn threads_from_before_workspaces_go_to_the_first_one() {
        let mut db = Db::open(&temp()).unwrap();
        let legacy = "aa.sessions:https://api.test";
        assert_eq!(db.import(S, legacy, vec![thread("a", 1, "Old", &[])], &none()).unwrap().len(), 1);
        assert!(db.import("other", legacy, vec![thread("a", 1, "Old", &[])], &none()).unwrap().is_empty());
        assert!(db.load("other").unwrap().imported);
    }

    #[test]
    fn saves_only_what_changed() {
        let mut db = Db::open(&temp()).unwrap();
        db.import(S, S, vec![thread("a", 1, "First", &["one", "two"]), thread("b", 0, "Other", &["kept"])], &none()).unwrap();
        let meta = json!({ "id": "a", "createdAt": 1, "title": "Renamed" });
        db.save(S, batch(json!({ "threads": [{ "thread": meta, "count": 3, "messages": [[2, { "id": "n", "role": "assistant", "text": "three" }]] }], "removed": [] })), &none()).unwrap();
        let t = db.load(S).unwrap().threads;
        assert_eq!(t.len(), 2, "a thread not in the batch stays");
        assert_eq!(t[0]["title"], "Renamed");
        assert_eq!(t[0]["messages"].as_array().unwrap().iter().map(|m| m["text"].as_str().unwrap()).collect::<Vec<_>>(), ["one", "two", "three"]);

        // a shorter history drops the rest, also from the search
        db.save(S, batch(json!({ "threads": [{ "thread": meta, "count": 1, "messages": [[0, { "id": "n", "role": "user", "text": "changed" }]] }], "removed": [] })), &none()).unwrap();
        assert!(db.search(S, "three").unwrap().is_empty() && db.search(S, "one").unwrap().is_empty());
        assert_eq!(ids(&db.search(S, "changed").unwrap()), ["a"]);

        // a gap is refused and changes nothing
        assert!(db.save(S, batch(json!({ "threads": [{ "thread": meta, "count": 9, "messages": [] }], "removed": [] })), &none()).is_err());
        db.save(S, batch(json!({ "threads": [], "removed": ["a"] })), &none()).unwrap();
        assert_eq!(db.load(S).unwrap().threads.len(), 1);
        assert!(db.search(S, "changed").unwrap().is_empty() && db.search(S, "renamed").unwrap().is_empty());
        db.conn.execute_batch("INSERT INTO threads_fts(threads_fts) VALUES ('integrity-check'); INSERT INTO messages_fts(messages_fts) VALUES ('integrity-check')").unwrap();
    }

    #[test]
    fn searches_titles_and_text_in_russian_by_prefix() {
        let mut db = Db::open(&temp()).unwrap();
        let mut tool = thread("t", 1, "Инструмент", &["смета"]);
        tool["messages"][0]["role"] = json!("tool");
        db.import(
            S,
            S,
            vec![
                thread("a", 3, "Смета по квартире", &["Посчитай СТЯЖКУ пола", "готово"]),
                thread("b", 2, "Другое", &["нужна смета на ремонт кухни"]),
                tool,
            ],
            &none(),
        )
        .unwrap();
        db.import("other", "other", vec![thread("c", 3, "Смета чужая", &[])], &none()).unwrap();
        let hits = db.search(S, "сме").unwrap();
        assert_eq!(ids(&hits), ["a", "b"], "the title first; tool input and other workspaces left out");
        assert_eq!(hits[0].title, "\u{2}Смета\u{3} по квартире");
        assert_eq!(hits[1].snippet.as_deref(), Some("нужна \u{2}смета\u{3} на ремонт кухни"));
        assert_eq!(ids(&db.search(S, "стяжк пол").unwrap()), ["a"]);
        assert!(db.search(S, "стяжк кухни").unwrap().is_empty(), "all words are needed");
    }

    #[test]
    fn query_syntax_is_only_text() {
        assert_eq!(fts_query("a\"b OR"), Some("\"a\"\"b\"* \"OR\"*".into()));
        assert_eq!(fts_query(" \"* - () "), None);
        let mut db = Db::open(&temp()).unwrap();
        db.import(S, S, vec![thread("a", 1, "T", &["say \"hello\" to foo-bar AND title:x"])], &none()).unwrap();
        for q in ["\"", "\"hello", "hello\"", "AND", "NOT", "NEAR(", "title:", "foo-bar", "^say", "he*", "(hello", "{a}:", "say\0to", "'", "\\", "", "🙂", "say 🙂", "+ -", "a\u{301}"] {
            db.search(S, q).unwrap_or_else(|err| panic!("{q:?}: {err}"));
        }
        assert_eq!(ids(&db.search(S, "\"hello\" foo-ba").unwrap()), ["a"]);
        assert_eq!(ids(&db.search(S, "title:").unwrap()), ["a"]);
    }

    #[test]
    fn vault_values_are_not_stored() {
        let path = temp();
        let mut db = Db::open(&path).unwrap();
        let r = Redactor::new([("KEY", "sk-verysecret")]);
        let stored = db.import(S, S, vec![thread("a", 1, "use sk-verysecret", &["sk-verysecret"])], &r).unwrap();
        assert_eq!(stored[0]["title"], "use [secret:KEY]");
        let m = json!([[1, { "id": "m", "role": "tool", "text": "{}", "result": "sk-verysecret" }]]);
        db.save(S, batch(json!({ "threads": [{ "thread": { "id": "a", "title": "t" }, "count": 2, "messages": m }], "removed": [] })), &r).unwrap();
        drop(db);
        let bytes = std::fs::read(&path).unwrap();
        assert!(!bytes.windows(13).any(|w| w == b"sk-verysecret"));
    }

    #[test]
    fn a_damaged_file_is_an_error_and_stays_as_it_is() {
        let path = temp();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let junk = b"this is not a database, but it is somebody's data".repeat(100);
        std::fs::write(&path, &junk).unwrap();
        assert!(Db::open(&path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), junk);

        // damaged in the middle
        let path = temp();
        let mut db = Db::open(&path).unwrap();
        let long = "слово ".repeat(5000);
        db.import(S, S, vec![thread("a", 1, "T", &[&long, &long])], &none()).unwrap();
        drop(db);
        let mut bytes = std::fs::read(&path).unwrap();
        let len = bytes.len();
        bytes[4096..len].fill(0x5a);
        std::fs::write(&path, &bytes).unwrap();
        assert!(Db::open(&path).is_err());
    }

    #[test]
    fn a_newer_file_is_refused() {
        let path = temp();
        Db::open(&path).unwrap().conn.pragma_update(None, "user_version", 99).unwrap();
        assert!(Db::open(&path).err().unwrap().contains("newer"));
    }
}
