use flate2::{Decompress, DecompressError, FlushDecompress, Status};

pub(crate) enum Inflated {
    Whole(Vec<u8>),
    Over,
    Cut,
}

// The zlib format when `zlib`, otherwise the bare stream a ZIP holds.
pub(crate) fn inflate(data: &[u8], zlib: bool, limit: usize) -> Result<Inflated, DecompressError> {
    let mut stream = Decompress::new(zlib);
    let mut out = Vec::new();
    let mut chunk = vec![0u8; 1 << 16];
    loop {
        let (read, made) = (stream.total_in(), stream.total_out());
        let status =
            stream.decompress(&data[read as usize..], &mut chunk, FlushDecompress::None)?;
        out.extend(&chunk[..(stream.total_out() - made) as usize]);
        if out.len() > limit {
            return Ok(Inflated::Over);
        }
        if status == Status::StreamEnd {
            return Ok(Inflated::Whole(out));
        }
        if stream.total_in() == read && stream.total_out() == made {
            return Ok(Inflated::Cut);
        }
    }
}
