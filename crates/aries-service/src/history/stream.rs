use super::{Items, codex_line_kind, codex_prev_kind, parse_codex_line};
use serde_json::Value;
use std::{
    fs::File,
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom},
    path::Path,
};

pub(crate) fn is_archive(path: &Path) -> bool {
    path.extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("zst"))
}

pub(crate) fn archive_stamp(path: &Path) -> Option<String> {
    if !is_archive(path) {
        return None;
    }
    let meta = path.metadata().ok()?;
    let modified = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?;
    #[cfg(unix)]
    let id = std::os::unix::fs::MetadataExt::ino(&meta);
    #[cfg(not(unix))]
    let id = 0;
    Some(format!("{id}:{}:{}", meta.len(), modified.as_nanos()))
}

pub(super) fn reader(path: &Path) -> io::Result<Box<dyn BufRead + Send>> {
    let file = File::open(path)?;
    if is_archive(path) {
        Ok(Box::new(BufReader::new(zstd::Decoder::new(file)?)))
    } else {
        Ok(Box::new(BufReader::with_capacity(128 * 1024, file)))
    }
}

pub(crate) struct CodexStream {
    input: Box<dyn BufRead + Send>,
    items: Items,
    buf: Vec<u8>,
    from: usize,
    offset: usize,
}

impl CodexStream {
    pub fn open(path: &Path, from: usize) -> io::Result<Self> {
        let mut items = Items::default();
        let mut offset = 0;
        let input: Box<dyn BufRead + Send> = if from > 0 && !is_archive(path) {
            let mut file = File::open(path)?;
            let len = file.metadata()?.len() as usize;
            if from >= len {
                offset = len;
            } else {
                file.seek(SeekFrom::Start((from - 1) as u64))?;
                let mut boundary = [0; 2];
                file.read_exact(&mut boundary)?;
                if boundary.contains(&b'\n') {
                    if let Some(kind) = codex_prev_kind(&mut file, from)? {
                        items.note_kind(kind);
                    }
                    offset = from;
                }
            }
            file.seek(SeekFrom::Start(offset as u64))?;
            Box::new(BufReader::new(file))
        } else {
            reader(path)?
        };
        Ok(Self {
            input,
            items,
            buf: Vec::new(),
            from,
            offset,
        })
    }

    pub fn offset(&self) -> usize {
        self.offset
    }

    pub fn next_item(&mut self) -> io::Result<Option<Value>> {
        loop {
            self.buf.clear();
            let n = self.input.read_until(b'\n', &mut self.buf)?;
            if n == 0
                || (!self.buf.ends_with(b"\n")
                    && serde_json::from_slice::<serde::de::IgnoredAny>(&self.buf).is_err())
            {
                return Ok(None);
            }
            let line = std::str::from_utf8(&self.buf).map_err(io::Error::other)?;
            let start = self.offset;
            self.offset += n;
            if start < self.from {
                if let Some(kind) = codex_line_kind(line) {
                    self.items.note_kind(kind);
                }
                continue;
            }
            parse_codex_line(&mut self.items, line);
            if let Some(item) = self.items.list.pop() {
                return Ok(Some(item));
            }
        }
    }
}

pub(crate) fn stream_codex(
    path: &Path,
    from: usize,
    mut emit: impl FnMut(Value) -> io::Result<()>,
) -> io::Result<usize> {
    let mut input = CodexStream::open(path, from)?;
    while let Some(item) = input.next_item()? {
        emit(item)?;
    }
    Ok(input.offset())
}

pub(crate) fn codex_preview(path: &Path) -> io::Result<Vec<Value>> {
    let mut preview = None;
    let mut input = CodexStream::open(path, 0)?;
    while let Some(item) = input.next_item()? {
        if item["type"] == "user_message" {
            return Ok(vec![item]);
        }
        preview.get_or_insert(item);
    }
    Ok(preview.into_iter().collect())
}
