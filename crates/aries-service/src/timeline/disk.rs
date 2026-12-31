use super::{
    Row, Timeline, clip_chars, item_at_ms, item_has_subagent_signal, normalize_item_on_read,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    borrow::Cow,
    collections::HashMap,
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

#[derive(Clone, Copy)]
pub(super) struct Position {
    pub offset: u64,
    pub bytes: u64,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Tool {
    pub id: String,
    pub(super) at_ms: Option<i64>,
    pub(super) output_is_error: bool,
    name: String,
    shell: bool,
    command: Option<String>,
    exit_code: Option<i64>,
}

impl Tool {
    fn new(item: &Value) -> Option<Self> {
        if item["type"] != "tool_call"
            || item["status"] != "completed"
            || !item["error"].is_null()
            || item_has_subagent_signal(item)
            || !matches!(item["detail"]["type"].as_str(), Some("shell" | "unknown"))
        {
            return None;
        }
        let detail = &item["detail"];
        Some(Self {
            id: item["callId"]
                .as_str()
                .filter(|id| !id.is_empty())?
                .to_owned(),
            at_ms: item_at_ms(item),
            output_is_error: detail["outputIsError"] == true,
            name: item["name"].as_str().unwrap_or("tool").to_owned(),
            shell: detail["type"] == "shell",
            command: detail["command"]
                .as_str()
                .map(|s| clip_chars(s.trim(), 120)),
            exit_code: detail["exitCode"].as_i64(),
        })
    }

    fn summary(&self) -> Value {
        let detail = if self.shell {
            json!({"type":"shell","command":self.command,"exitCode":self.exit_code})
        } else {
            json!({"type":"unknown"})
        };
        json!({"type":"tool_call","name":self.name,"callId":self.id,"status":"completed","detail":detail})
    }
}

#[derive(Default)]
pub(super) struct Backing {
    pub positions: HashMap<u64, Position>,
    pub tools: HashMap<u64, Tool>,
}

impl Backing {
    pub fn record(&mut self, row: &mut Row, position: Position) {
        self.positions.insert(row.start, position);
        if let Some(tool) = Tool::new(&row.item) {
            self.tools.insert(row.start, tool);
            row.item = Value::Null;
        } else {
            self.tools.remove(&row.start);
        }
    }

    pub fn call_id<'a>(&'a self, row: &'a Row) -> Option<&'a str> {
        if let Some(tool) = self.tools.get(&row.start) {
            return Some(&tool.id);
        }
        if row.item["type"] == "tool_call" {
            return row.item["callId"].as_str().filter(|id| !id.is_empty());
        }
        None
    }

    pub fn bytes(&self) -> usize {
        self.positions.capacity() * 32
            + self.tools.capacity() * 144
            + self
                .tools
                .values()
                .map(|t| t.id.len() + t.name.len() + t.command.as_ref().map_or(0, String::len))
                .sum::<usize>()
    }
}

enum Source {
    Memory(Value),
    Stored(u64, u64, Position),
}

pub(crate) struct Snapshot {
    reader: Reader,
    rows: Vec<Source>,
}

impl Snapshot {
    pub fn items(mut self) -> impl Iterator<Item = io::Result<Value>> {
        self.rows.into_iter().map(move |row| match row {
            Source::Memory(item) => Ok(item),
            Source::Stored(start, end, pos) => self.reader.read(start, end, pos),
        })
    }
}

pub(super) struct Reader {
    path: PathBuf,
    file: Option<File>,
    buffer: Vec<u8>,
}

impl Reader {
    pub fn new(path: &Path) -> Self {
        Self {
            path: path.to_owned(),
            file: None,
            buffer: Vec::new(),
        }
    }

    pub fn read(&mut self, start: u64, end: u64, pos: Position) -> io::Result<Value> {
        if self.file.is_none() {
            self.file = Some(File::open(&self.path)?);
        }
        let file = self.file.as_mut().unwrap();
        file.seek(SeekFrom::Start(pos.offset))?;
        self.buffer.clear();
        file.take(pos.bytes).read_to_end(&mut self.buffer)?;
        let mut line: Value = serde_json::from_slice(&self.buffer)?;
        if self.buffer.len() as u64 != pos.bytes || line["s"] != start || line["e"] != end {
            return Err(io::Error::other("Timeline row changed on disk"));
        }
        let mut item = line["i"].take();
        normalize_item_on_read(&mut item);
        Ok(item)
    }
}

impl Timeline {
    fn snapshot_rows(&self, rows: &[Row]) -> io::Result<Snapshot> {
        let mut reader = Reader::new(&self.path);
        let mut sources = Vec::with_capacity(rows.len());
        for row in rows {
            if !self.unsaved.contains(&row.start)
                && let Some(pos) = self.backing.positions.get(&row.start)
            {
                if reader.file.is_none() {
                    reader.file = Some(File::open(&self.path)?);
                }
                sources.push(Source::Stored(row.start, row.end, *pos));
            } else {
                sources.push(Source::Memory(row.item.clone()));
            }
        }
        Ok(Snapshot {
            reader,
            rows: sources,
        })
    }

    pub fn snapshot(&self) -> io::Result<Snapshot> {
        self.snapshot_rows(&self.rows)
    }

    pub fn snapshot_call(&self, id: &str) -> io::Result<Option<Snapshot>> {
        self.call_index
            .get(id)
            .and_then(|idx| self.rows.get(*idx))
            .map(|row| self.snapshot_rows(std::slice::from_ref(row)))
            .transpose()
    }

    pub(super) fn resolve<'a>(
        &self,
        row: &'a Row,
        reader: &mut Reader,
    ) -> io::Result<Cow<'a, Value>> {
        let Some(tool) = self.backing.tools.get(&row.start) else {
            return Ok(Cow::Borrowed(&row.item));
        };
        let pos = self
            .backing
            .positions
            .get(&row.start)
            .ok_or_else(|| io::Error::other("Missing timeline offset"))?;
        let item = reader.read(row.start, row.end, *pos)?;
        if item["callId"] != tool.id {
            return Err(io::Error::other("Timeline tool changed on disk"));
        }
        Ok(Cow::Owned(item))
    }

    pub(super) fn summary<'a>(&self, row: &'a Row) -> Cow<'a, Value> {
        match self.backing.tools.get(&row.start) {
            Some(tool) => Cow::Owned(tool.summary()),
            None => Cow::Borrowed(&row.item),
        }
    }

    pub fn summaries(&self) -> impl DoubleEndedIterator<Item = Cow<'_, Value>> {
        self.rows.iter().map(|row| self.summary(row))
    }

    pub fn has_deferred_tools(&self) -> bool {
        !self.backing.tools.is_empty()
    }

    pub fn visit(&self, mut emit: impl FnMut(&Value) -> io::Result<()>) -> io::Result<()> {
        let mut reader = Reader::new(&self.path);
        for row in &self.rows {
            emit(self.resolve(row, &mut reader)?.as_ref())?;
        }
        Ok(())
    }
}
