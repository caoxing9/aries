use super::{
    Row, Timeline,
    disk::{Backing, Position, Reader, Tool},
};
use rusqlite::{Connection, OpenFlags, params};
use serde_json::Value;
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

const MIN_INDEX_SIZE: u64 = 8 * 1024 * 1024;

pub(super) fn fingerprint(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if meta.len() < MIN_INDEX_SIZE {
        return None;
    }
    let modified = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    #[cfg(unix)]
    let id = std::os::unix::fs::MetadataExt::ino(&meta);
    #[cfg(not(unix))]
    let id = 0;
    Some(format!("v1:{id}:{}:{}", meta.len(), modified.as_nanos()))
}

pub(super) fn path(log: &Path) -> PathBuf {
    log.with_extension("jsonl.idx.sqlite")
}

pub(super) fn read(log: &Path) -> Option<Timeline> {
    let stamp = fingerprint(log)?;
    let db = Connection::open_with_flags(path(log), OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    let (seq, count): (u64, usize) = db
        .query_row("SELECT seq,n FROM metadata WHERE stamp=?1", [&stamp], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .ok()?;
    let mut query = db
        .prepare("SELECT s,e,offset,bytes,tool FROM positions ORDER BY s")
        .ok()?;
    let mut cursor = query.query([]).ok()?;
    let mut reader = Reader::new(log);
    let mut rows = Vec::new();
    let mut backing = Backing::default();
    while let Some(r) = cursor.next().ok()? {
        let start = r.get(0).ok()?;
        let end = r.get(1).ok()?;
        let pos = Position {
            offset: r.get(2).ok()?,
            bytes: r.get(3).ok()?,
        };
        let item = if let Some(bytes) = r.get::<_, Option<Vec<u8>>>(4).ok()? {
            let tool: Tool = serde_json::from_slice(&bytes).ok()?;
            backing.tools.insert(start, tool);
            Value::Null
        } else {
            reader.read(start, end, pos).ok()?
        };
        backing.positions.insert(start, pos);
        rows.push(Row { start, end, item });
    }
    if rows.len() != count || fingerprint(log)? != stamp {
        return None;
    }
    Some(Timeline::from_rows(log.to_owned(), rows, seq, backing))
}

impl Timeline {
    pub(super) fn cache_index(&self) {
        if self.has_unsaved() || self.rows.len() != self.backing.positions.len() {
            return;
        }
        if let Some(stamp) = fingerprint(&self.path) {
            let _ = self.write_index(&stamp);
        }
    }

    pub(super) fn write_index(&self, stamp: &str) -> io::Result<()> {
        let file = tempfile::NamedTempFile::new_in(self.path.parent().unwrap())?;
        let mut db = Connection::open(file.path()).map_err(io::Error::other)?;
        let tx = db.transaction().map_err(io::Error::other)?;
        tx.execute_batch("CREATE TABLE metadata(stamp TEXT,seq INTEGER,n INTEGER);
            CREATE TABLE positions(s INTEGER PRIMARY KEY,e INTEGER,offset INTEGER,bytes INTEGER,tool BLOB);")
            .map_err(io::Error::other)?;
        tx.execute(
            "INSERT INTO metadata VALUES(?,?,?)",
            params![stamp, self.seq, self.rows.len()],
        )
        .map_err(io::Error::other)?;
        {
            let mut insert = tx
                .prepare("INSERT INTO positions VALUES(?,?,?,?,?)")
                .map_err(io::Error::other)?;
            for row in &self.rows {
                let Some(pos) = self.backing.positions.get(&row.start) else {
                    return Ok(());
                };
                let tool = self
                    .backing
                    .tools
                    .get(&row.start)
                    .map(serde_json::to_vec)
                    .transpose()?;
                insert
                    .execute(params![row.start, row.end, pos.offset, pos.bytes, tool])
                    .map_err(io::Error::other)?;
            }
        }
        tx.commit().map_err(io::Error::other)?;
        drop(db);
        if fingerprint(&self.path).as_deref() == Some(stamp) {
            file.persist(path(&self.path))?;
        }
        Ok(())
    }
}
