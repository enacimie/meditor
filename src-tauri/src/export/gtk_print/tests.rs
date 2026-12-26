//! `start` against a real WebKitGTK: what a print leaves behind when the
//! command has stopped waiting for it, when it answers in time and when it
//! fails.
//!
//! Not a `#[test]` of its own. gtk-rs allows GTK on one thread per process and
//! libtest gives each test a thread, so `gtk_print_lays_each_paper_out_one_
//! sheet_per_page` in `paper.rs` calls this at its end, and the same CI step
//! runs it.

use super::*;
use crate::export::staging::deliver;
use std::cell::Cell;
use std::path::PathBuf;
use std::time::{Duration, Instant};
use webkit2gtk::LoadEvent;

const OLD: &[u8] = b"what was there";
const LIMIT: Duration = Duration::from_secs(60);

/// Run the main loop until `done`.
fn pump_until(done: impl Fn() -> bool, what: &str) {
    let deadline = Instant::now() + LIMIT;
    while !done() {
        assert!(Instant::now() < deadline, "{what}");
        gtk::main_iteration_do(false);
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Three sheets of paged.js's, loaded and ready to print.
fn loaded_view() -> (gtk::Window, webkit2gtk::WebView) {
    use gtk::prelude::*;
    let view = webkit2gtk::WebView::new();
    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    window.add(&view);
    window.show_all();
    let loaded = Rc::new(Cell::new(false));
    let signal = Rc::clone(&loaded);
    view.connect_load_changed(move |_, event| {
        if event == LoadEvent::Finished {
            signal.set(true);
        }
    });
    view.load_html(&crate::paper::print_fixture::paged_document(3), None);
    pump_until(|| loaded.get(), "the fixture should finish loading");
    (window, view)
}

/// One print on its way: the command's hold on the staging folder, the test's,
/// which keeps the folder to look into, and the channel.
struct Print {
    command: Arc<Staging>,
    seen: Arc<Staging>,
    done: Sender<Result<(), String>>,
    answer: mpsc::Receiver<Result<(), String>>,
}

fn staged(destination: &Path) -> Print {
    let command = Arc::new(Staging::beside(destination).expect("a staging folder"));
    let seen = Arc::clone(&command);
    let (done, answer) = mpsc::channel();
    Print {
        command,
        seen,
        done,
        answer,
    }
}

pub(crate) fn a_print_that_outlives_the_wait() {
    gtk::init().expect("GTK should start; this test needs a display");
    let folder: PathBuf =
        std::env::temp_dir().join(format!("meditor-gtk-late-{}", std::process::id()));
    std::fs::create_dir_all(&folder).expect("a folder for the test");
    let destination = folder.join("out.pdf");
    std::fs::write(&destination, OLD).expect("a destination that is already there");
    let (_window, view) = loaded_view();
    let page_setup = crate::paper::gtk_page_setup(None, true, None);
    let pages = |pdf: &[u8]| pdf.windows(9).filter(|w| *w == b"/MediaBox").count();

    // ── The command gives up before the print has ended ───────────────
    let print = staged(&destination);
    start(
        &view,
        &page_setup,
        Arc::clone(&print.command),
        print.done,
        Locale::En,
    );
    // Nothing has run the main loop since, so no signal can have arrived.
    let told = deliver(
        print.answer,
        Duration::ZERO,
        print.command,
        &destination,
        Locale::En,
    );
    assert_eq!(told, Err(t(Locale::En, "pdf.timeout")));
    pump_until(
        || Arc::strong_count(&print.seen) == 1,
        "the print should end and let go of its folder",
    );
    let late = std::fs::read(print.seen.file()).expect("the late print, set aside");
    assert_eq!(
        pages(&late),
        3,
        "the print should have run on to its last page"
    );
    assert_eq!(
        std::fs::read(&destination).expect("the old file"),
        OLD,
        "a print the command gave up on should not reach the destination",
    );
    let aside = print.seen.file().to_path_buf();
    drop(print.seen);
    assert!(
        !aside.parent().expect("the staging folder").exists(),
        "the late file and its folder should be gone",
    );

    // ── A print that fails ────────────────────────────────────────────
    let print = staged(&destination);
    // Its folder gone from under it, the printer has nowhere to write.
    std::fs::remove_dir(print.seen.file().parent().expect("the staging folder"))
        .expect("the empty folder just made");
    start(
        &view,
        &page_setup,
        Arc::clone(&print.command),
        print.done,
        Locale::En,
    );
    pump_until(
        || Arc::strong_count(&print.seen) == 2,
        "a failed print should let go of its folder too",
    );
    let told = deliver(print.answer, LIMIT, print.command, &destination, Locale::En);
    let error = told.expect_err("the print should have failed");
    assert!(
        error.contains("out.pdf"),
        "WebKitGTK's own reason should reach the reader, got {error}",
    );
    assert_eq!(std::fs::read(&destination).expect("the old file"), OLD);
    drop(print.seen);

    // ── And one that ends in time ─────────────────────────────────────
    let print = staged(&destination);
    start(
        &view,
        &page_setup,
        Arc::clone(&print.command),
        print.done,
        Locale::En,
    );
    pump_until(
        || Arc::strong_count(&print.seen) == 2,
        "the print should end",
    );
    deliver(print.answer, LIMIT, print.command, &destination, Locale::En).expect("delivered");
    assert_eq!(pages(&std::fs::read(&destination).expect("the PDF")), 3);
    drop(print.seen);

    std::fs::remove_file(&destination).expect("the destination");
    std::fs::remove_dir(&folder).expect("nothing should be left beside the destination");
}
