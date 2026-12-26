//! `export_pdf`'s `PrintToPdf` route against a real WebView2: a print the
//! command stopped waiting for, and one it did not.
//!
//! Run by the same Windows-only CI step as `webview2_print_tests`:
//!
//! ```sh
//! cargo test --lib -- --ignored --test-threads=1 webview2_print
//! ```

use super::print_fixture::paged_document;
use super::webview2_engine::{load, start};
use super::webview2_print_settings;
use crate::export::{deliver, start_print_to_pdf, Staging};
use crate::locale::{t, Locale};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};
use windows::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, PeekMessageW, TranslateMessage, MSG, PM_REMOVE,
};

const OLD: &[u8] = b"what was there";
const LIMIT: Duration = Duration::from_secs(60);

/// Run the message loop WebView2 answers through until `done`.
fn pump_until(done: impl Fn() -> bool, what: &str) {
    let deadline = Instant::now() + LIMIT;
    let mut message = MSG::default();
    while !done() {
        assert!(Instant::now() < deadline, "{what}");
        unsafe {
            while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
#[ignore = "needs WebView2 and a desktop; CI runs it on Windows only"]
fn webview2_print_that_outlives_the_wait_never_reaches_the_destination() {
    let engine = start();
    load(&engine, &paged_document(3));
    let (printer, environment) = engine.printer();
    let settings = webview2_print_settings(&environment, None, true, None)
        .expect("the application's print settings");
    let folder = std::env::temp_dir().join(format!("meditor-webview2-late-{}", std::process::id()));
    std::fs::create_dir_all(&folder).expect("a folder for the test");
    let destination = folder.join("out.pdf");
    std::fs::write(&destination, OLD).expect("a destination that is already there");

    // ── The command gives up before the print has ended ───────────────
    let command = Arc::new(Staging::beside(&destination).expect("a staging folder"));
    let seen = Arc::clone(&command);
    let (done, answer) = mpsc::channel();
    start_print_to_pdf(&printer, &settings, Arc::clone(&command), Locale::En, done)
        .expect("the print should start");
    // Nothing has run the message loop since, so no answer can have arrived.
    let told = deliver(answer, Duration::ZERO, command, &destination, Locale::En);
    assert_eq!(told, Err(t(Locale::En, "pdf.timeout")));
    pump_until(
        || Arc::strong_count(&seen) == 1,
        "the print should end and let go of its folder",
    );
    let late = std::fs::read(seen.file()).expect("the late print, set aside");
    assert!(late.starts_with(b"%PDF-"), "the print should have run on");
    assert_eq!(
        std::fs::read(&destination).expect("the old file"),
        OLD,
        "a print the command gave up on should not reach the destination",
    );
    let aside = seen.file().to_path_buf();
    drop(seen);
    assert!(
        !aside.parent().expect("the staging folder").exists(),
        "the late file and its folder should be gone",
    );

    // ── And one that ends in time ─────────────────────────────────────
    let command = Arc::new(Staging::beside(&destination).expect("a staging folder"));
    let (done, answer) = mpsc::channel();
    start_print_to_pdf(&printer, &settings, Arc::clone(&command), Locale::En, done)
        .expect("the print should start");
    // As in the application: waiting on another thread, so the file is moved
    // the moment WebView2 answers, which it must have closed by then.
    let target = destination.clone();
    let waiting = std::thread::spawn(move || deliver(answer, LIMIT, command, &target, Locale::En));
    pump_until(|| waiting.is_finished(), "the print should end");
    waiting
        .join()
        .expect("the waiting thread")
        .expect("delivered");
    let pdf = std::fs::read(&destination).expect("the PDF");
    assert!(
        pdf.starts_with(b"%PDF-"),
        "the destination should be the PDF"
    );

    std::fs::remove_file(&destination).expect("the destination");
    std::fs::remove_dir(&folder).expect("nothing should be left beside the destination");
}
