use super::{Timeline, disk::Backing, index, storage::encode};
use std::{
    fs,
    io::{self, BufWriter, Write},
    path::Path,
};

pub(crate) struct StagedLog {
    pub timeline: Timeline,
    pub end: usize,
    pub archive: Option<String>,
    file: Option<tempfile::NamedTempFile>,
    index: Option<(String, tempfile::NamedTempFile)>,
}

impl StagedLog {
    pub fn open(path: &Path, cancel_unfinished: bool) -> io::Result<Self> {
        let (mut timeline, stamp) = if let Some(timeline) = index::read(path) {
            (timeline, None)
        } else {
            let stamp = index::fingerprint(path);
            (Timeline::scan_log(path)?, stamp)
        };
        if cancel_unfinished {
            for item in timeline.unfinished("canceled") {
                timeline.push_owned(item);
            }
        }
        if timeline.needs_compaction {
            let (file, positions) = timeline.stage_rewrite(timeline.rows.len())?;
            timeline.use_positions(positions);
            let stamp = index::fingerprint(file.path());
            return Ok(Self::new(timeline, 0, Some(file), stamp));
        }
        Ok(Self::new(timeline, 0, None, stamp))
    }

    fn new(
        timeline: Timeline,
        end: usize,
        file: Option<tempfile::NamedTempFile>,
        stamp: Option<String>,
    ) -> Self {
        let index = stamp
            .filter(|_| !timeline.has_unsaved())
            .and_then(|stamp| timeline.stage_index(&stamp).ok().map(|file| (stamp, file)));
        Self {
            timeline,
            end,
            archive: None,
            file,
            index,
        }
    }

    pub fn import(path: &Path, source: &Path) -> io::Result<Self> {
        let dir = path
            .parent()
            .ok_or_else(|| io::Error::other("No timeline directory"))?;
        fs::create_dir_all(dir)?;
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        let mut timeline = Timeline::from_rows(path.to_owned(), Vec::new(), 0, Backing::default());
        let mut offset = 0;
        let mut buffer = Vec::new();
        let mut writer = BufWriter::with_capacity(128 * 1024, file.as_file_mut());
        let archive = crate::history::archive_stamp(source);
        let end = crate::history::stream_codex(source, 0, |item| {
            let is_call = item["type"] == "tool_call";
            timeline.push_owned(item);
            if is_call || timeline.unsaved.len() >= 256 {
                timeline.drain_into(&mut writer, &mut buffer, &mut offset)?;
            }
            Ok(())
        })?;
        timeline.drain_into(&mut writer, &mut buffer, &mut offset)?;
        writer.flush()?;
        drop(writer);
        file.as_file().sync_all()?;
        if timeline.is_empty() {
            return Ok(Self::new(timeline, 0, None, None));
        }
        let stamp = index::fingerprint(file.path());
        let mut result = Self::new(timeline, end, Some(file), stamp);
        result.archive = archive;
        Ok(result)
    }

    pub fn replaces_log(&self) -> bool {
        self.file.is_some()
    }

    pub fn publish(self) -> io::Result<(Timeline, usize)> {
        let path = &self.timeline.path;
        if let Some(file) = self.file {
            file.persist(path)?;
            let _ = fs::remove_file(index::path(path));
        }
        if let Some((stamp, file)) = self.index
            && index::fingerprint(path).as_deref() == Some(stamp.as_str())
        {
            let _ = file.persist(index::path(path));
        }
        Ok((self.timeline, self.end))
    }
}

impl Timeline {
    fn drain_into(
        &mut self,
        file: &mut impl Write,
        buf: &mut Vec<u8>,
        offset: &mut u64,
    ) -> io::Result<()> {
        while let Some(start) = self.unsaved.first().copied() {
            let idx = self
                .rows
                .binary_search_by_key(&start, |r| r.start)
                .map_err(|_| io::Error::other("Missing pending row"))?;
            let row = &self.rows[idx];
            buf.clear();
            encode(row, &row.item, buf);
            file.write_all(buf)?;
            let bytes = buf.len() as u64;
            self.ack_saved(&[(start, row.end, bytes)], *offset);
            *offset += bytes;
        }
        Ok(())
    }
}
