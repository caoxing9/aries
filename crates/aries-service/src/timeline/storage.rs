use super::{
    Row, Timeline,
    disk::{Backing, Position, Reader},
    index, normalize_item_on_read,
};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::{BTreeSet, HashMap},
    fs,
    io::{self, BufRead, BufReader, BufWriter, Write},
    path::{Path, PathBuf},
};

#[derive(Serialize)]
struct Line<'a> {
    s: u64,
    e: u64,
    i: &'a Value,
}

pub(super) fn encode(row: &Row, item: &Value, buf: &mut Vec<u8>) {
    serde_json::to_writer(
        &mut *buf,
        &Line {
            s: row.start,
            e: row.end,
            i: item,
        },
    )
    .unwrap();
    buf.push(b'\n');
}

impl Timeline {
    pub(super) fn from_rows(path: PathBuf, rows: Vec<Row>, floor: u64, backing: Backing) -> Self {
        let mut call_index = HashMap::new();
        let mut seq = floor;
        for (idx, row) in rows.iter().enumerate() {
            seq = seq.max(row.end);
            if let Some(call) = backing.call_id(row) {
                call_index.insert(call.to_owned(), idx);
            }
        }
        Self {
            rows,
            call_index,
            path,
            seq,
            backing,
            unsaved: BTreeSet::new(),
            estimated: Default::default(),
            needs_compaction: false,
        }
    }

    pub fn load(path: PathBuf) -> io::Result<Self> {
        let mut loaded = Self::preload(&path)?;
        loaded.compact_if_needed()?;
        Ok(loaded)
    }

    pub fn compact_if_needed(&mut self) -> io::Result<()> {
        if self.needs_compaction {
            self.rewrite(self.rows.len())?;
            self.cache_index();
        }
        Ok(())
    }

    pub fn read_only(path: &Path) -> io::Result<Self> {
        Self::read_log(path, false)
    }

    pub fn preload(path: &Path) -> io::Result<Self> {
        Self::read_log(path, true)
    }

    fn read_log(path: &Path, build_index: bool) -> io::Result<Self> {
        if let Some(timeline) = index::read(path) {
            return Ok(timeline);
        }
        let initial = build_index.then(|| index::fingerprint(path)).flatten();
        let mut backing = Backing::default();
        let mut rows = Vec::new();
        let mut by_start = HashMap::new();
        let mut lines = 0;
        let mut floor = 0;
        match fs::File::open(path) {
            Ok(file) => {
                let mut reader = BufReader::with_capacity(128 * 1024, file);
                let mut line = String::new();
                let mut offset = 0;
                loop {
                    line.clear();
                    let bytes = reader.read_line(&mut line)? as u64;
                    if bytes == 0 {
                        break;
                    }
                    let pos = Position { offset, bytes };
                    offset += bytes;
                    let Ok(mut entry) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    if let Some(seq) = entry["seqFloor"].as_u64() {
                        floor = floor.max(seq);
                        continue;
                    }
                    let (Some(start), Some(end)) = (entry["s"].as_u64(), entry["e"].as_u64())
                    else {
                        continue;
                    };
                    lines += 1;
                    let mut row = Row {
                        start,
                        end,
                        item: entry["i"].take(),
                    };
                    normalize_item_on_read(&mut row.item);
                    backing.record(&mut row, pos);
                    if let Some(&idx) = by_start.get(&start) {
                        rows[idx] = row;
                    } else {
                        by_start.insert(start, rows.len());
                        rows.push(row);
                    }
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        drop(by_start);
        rows.sort_unstable_by_key(|r| r.start);
        let mut timeline = Self::from_rows(path.to_owned(), rows, floor, backing);
        timeline.needs_compaction = lines > 64 && lines > timeline.rows.len() * 2;
        if !timeline.needs_compaction
            && let Some(stamp) = initial
        {
            let _ = timeline.write_index(&stamp);
        }
        Ok(timeline)
    }

    pub(super) fn rewrite(&mut self, keep: usize) -> io::Result<()> {
        let dir = self
            .path
            .parent()
            .ok_or_else(|| io::Error::other("No timeline directory"))?;
        fs::create_dir_all(dir)?;
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        let mut positions = HashMap::with_capacity(keep);
        {
            let mut reader = Reader::new(&self.path);
            let mut out = BufWriter::new(file.as_file_mut());
            let mut buf = Vec::new();
            let mut offset = 0;
            let mut max_end = 0;
            for row in &self.rows[..keep] {
                buf.clear();
                encode(row, self.resolve(row, &mut reader)?.as_ref(), &mut buf);
                out.write_all(&buf)?;
                let bytes = buf.len() as u64;
                positions.insert(row.start, Position { offset, bytes });
                offset += bytes;
                max_end = max_end.max(row.end);
            }
            if self.seq > max_end {
                writeln!(out, "{{\"seqFloor\":{}}}", self.seq)?;
            }
            out.flush()?;
        }
        file.as_file().sync_all()?;
        file.persist(&self.path)?;
        let _ = fs::remove_file(index::path(&self.path));
        self.needs_compaction = false;
        self.backing.positions = positions;
        self.backing
            .tools
            .retain(|s, _| self.backing.positions.contains_key(s));
        self.estimated.set(None);
        Ok(())
    }

    pub fn estimated_bytes(&self) -> usize {
        if let Some(bytes) = self.estimated.get() {
            return bytes;
        }
        let bytes = self.rows.capacity() * size_of::<Row>()
            + self.rows.iter().map(|r| cost(&r.item)).sum::<usize>()
            + self.call_index.capacity() * 48
            + self.call_index.keys().map(String::len).sum::<usize>()
            + self.backing.bytes();
        self.estimated.set(Some(bytes));
        bytes
    }
}

fn cost(v: &Value) -> usize {
    match v {
        Value::Object(m) => m.iter().map(|(k, v)| 96 + k.len() + cost(v)).sum(),
        Value::Array(a) => a.len() * size_of::<Value>() + a.iter().map(cost).sum::<usize>(),
        Value::String(s) => s.capacity(),
        _ => 0,
    }
}
