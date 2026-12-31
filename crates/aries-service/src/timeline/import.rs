use super::{Timeline, disk::Backing, storage::encode};
use std::{
    fs,
    io::{self, BufWriter, Write},
    path::Path,
};

pub(crate) struct Import {
    timeline: Timeline,
    end: usize,
    file: tempfile::NamedTempFile,
}

impl Import {
    pub fn prepare(path: &Path, source: &Path) -> io::Result<Self> {
        let dir = path
            .parent()
            .ok_or_else(|| io::Error::other("No timeline directory"))?;
        fs::create_dir_all(dir)?;
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        let mut timeline = Timeline::from_rows(path.to_owned(), Vec::new(), 0, Backing::default());
        let mut offset = 0;
        let mut buffer = Vec::new();
        let mut writer = BufWriter::with_capacity(128 * 1024, file.as_file_mut());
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
        Ok(Self {
            timeline,
            end,
            file,
        })
    }

    pub fn publish(self) -> io::Result<(Timeline, usize)> {
        if self.timeline.is_empty() {
            return Ok((self.timeline, 0));
        }
        self.file.persist(&self.timeline.path)?;
        self.timeline.cache_index();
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
