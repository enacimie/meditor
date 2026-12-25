//! The private folder a PDF is printed into before it goes where the reader
//! asked for it.
//!
//! Neither WebKitGTK nor WebView2's `PrintToPdf` can cancel a print: one the
//! command has stopped waiting for runs on, and writes its file whenever it
//! is done. So the engine is never given the destination. It writes into a new
//! folder beside it, and only a command that is still waiting moves the file
//! across. The folder goes when both the command and the print have let go of
//! it, whichever is last.

use crate::locale::{t, tf, Locale};
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Receiver;
use std::sync::Arc;
use std::time::Duration;

/// How long `export_pdf` waits for a print to a file.
const PRINT_LIMIT: Duration = Duration::from_secs(60);

pub(crate) struct Staging {
    folder: PathBuf,
    file: PathBuf,
}

impl Staging {
    /// A new folder next to `destination`, on the same volume, so the move at
    /// the end is a rename.
    pub(crate) fn beside(destination: &Path) -> std::io::Result<Self> {
        let (Some(parent), Some(name)) = (destination.parent(), destination.file_name()) else {
            return Err(std::io::ErrorKind::InvalidInput.into());
        };
        // A name nobody can plant in advance, and `create` refuses one that
        // is there anyway.
        let random = RandomState::new().build_hasher().finish();
        let folder = parent.join(format!(".meditor-print-{random:016x}"));
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut builder = std::fs::DirBuilder::new();
        // Nobody else gets to put anything where the engine is about to write.
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&folder)?;
        Ok(Self {
            file: folder.join(name),
            folder,
        })
    }

    /// Where the engine is to write.
    pub(crate) fn file(&self) -> &Path {
        &self.file
    }

    /// Move what the engine wrote to `destination`, if it is a PDF: what is
    /// already there is not replaced by an empty or broken one.
    fn publish(&self, loc: Locale, destination: &Path) -> Result<(), String> {
        let metadata = std::fs::metadata(&self.file).map_err(|e| e.to_string())?;
        if metadata.len() == 0 {
            return Err(t(loc, "pdf.emptyFile"));
        }
        let mut header = [0_u8; 5];
        std::fs::File::open(&self.file)
            .and_then(|mut file| file.read_exact(&mut header))
            .map_err(|e| e.to_string())?;
        if &header != b"%PDF-" {
            return Err(t(loc, "pdf.invalidPdf"));
        }
        std::fs::rename(&self.file, destination).map_err(|e| e.to_string())
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        // Only what this export made: the printed file, if it was never moved,
        // and then its folder, which stays if anything else turns up in it.
        let _ = std::fs::remove_file(&self.file);
        if let Err(error) = std::fs::remove_dir(&self.folder) {
            eprintln!("left {} behind: {error}", self.folder.display());
        }
    }
}

/// Wait, on this thread, for the print's answer, and move its file to
/// `destination` only if it came within `limit`. Once this has given up,
/// nothing writes there: the print only ever had the staging folder.
pub(crate) fn deliver(
    answer: Receiver<Result<(), String>>,
    limit: Duration,
    staging: Arc<Staging>,
    destination: &Path,
    loc: Locale,
) -> Result<(), String> {
    answer
        .recv_timeout(limit)
        .map_err(|_| t(loc, "pdf.timeout"))??;
    staging.publish(loc, destination)
}

/// `deliver` off the async runtime's threads, with the application's limit.
pub(super) async fn delivered(
    answer: Receiver<Result<(), String>>,
    staging: Arc<Staging>,
    destination: &Path,
    loc: Locale,
) -> Result<(), String> {
    let destination = destination.to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        deliver(answer, PRINT_LIMIT, staging, &destination, loc)
    })
    .await
    .map_err(|error| tf(loc, "pdf.waitFailed", &error.to_string()))?
}

#[cfg(test)]
mod tests;
