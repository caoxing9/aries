use super::{Row, Timeline, clip_chars, item_has_subagent_signal, normalize_item_on_read};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    borrow::Cow,
    collections::HashMap,
    fs::File,
    io::{self, BufReader, Read, Seek, SeekFrom},
    path::Path,
};

#[derive(Clone, Copy)]
pub(super) struct Position {
    pub offset: u64,
    pub bytes: u64,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Tool {
    pub id: String,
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
            + self.tools.capacity() * 128
            + self
                .tools
                .values()
                .map(|t| t.id.len() + t.name.len() + t.command.as_ref().map_or(0, String::len))
                .sum::<usize>()
    }
}

pub(super) struct Reader<'a> {
    path: &'a Path,
    file: Option<BufReader<File>>,
    buffer: Vec<u8>,
}

impl<'a> Reader<'a> {
    pub fn new(path: &'a Path) -> Self {
        Self {
            path,
            file: None,
            buffer: Vec::new(),
        }
    }

    pub fn read(&mut self, start: u64, end: u64, pos: Position) -> io::Result<Value> {
        if self.file.is_none() {
            self.file = Some(BufReader::new(File::open(self.path)?));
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
    pub(super) fn resolve<'a>(
        &self,
        row: &'a Row,
        reader: &mut Reader<'_>,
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
