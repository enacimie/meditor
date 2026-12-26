//! What becomes of the destination, with the print played by the test: the
//! real engines are in `gtk_print/tests.rs` and, on Windows,
//! `paper/webview2_print_aside_tests.rs`.

use super::*;
use std::sync::mpsc;

const OLD: &[u8] = b"what was there";
const PDF: &[u8] = b"%PDF-1.7 printed";

/// A folder of the test's own, and a destination in it.
fn scratch(tag: &str) -> (PathBuf, PathBuf) {
    let folder = std::env::temp_dir().join(format!("meditor-staging-{}-{tag}", std::process::id()));
    std::fs::create_dir_all(&folder).expect("a folder for the test");
    let destination = folder.join("out.pdf");
    std::fs::write(&destination, OLD).expect("a destination that is already there");
    (folder, destination)
}

/// Remove the test's folder, which fails if a print left anything in it.
fn nothing_else_left(folder: &Path, destination: &Path) {
    std::fs::remove_file(destination).expect("the destination");
    std::fs::remove_dir(folder).expect("nothing should be left beside the destination");
}

#[test]
fn a_print_that_answers_in_time_is_moved_into_place() {
    let (folder, destination) = scratch("in-time");
    let staging = Arc::new(Staging::beside(&destination).expect("a staging folder"));
    let print = Arc::clone(&staging);
    let (done, answer) = mpsc::channel();
    std::fs::write(print.file(), PDF).expect("the print");
    done.send(Ok(())).expect("the print's answer");

    deliver(answer, PRINT_LIMIT, staging, &destination, Locale::En).expect("delivered");
    drop(print);

    assert_eq!(std::fs::read(&destination).expect("the PDF"), PDF);
    nothing_else_left(&folder, &destination);
}

#[test]
fn a_print_that_outlives_the_wait_never_reaches_the_destination() {
    let (folder, destination) = scratch("late");
    let staging = Arc::new(Staging::beside(&destination).expect("a staging folder"));
    let print = Arc::clone(&staging);
    let (done, answer) = mpsc::channel();

    let told = deliver(answer, Duration::ZERO, staging, &destination, Locale::En);
    assert_eq!(told, Err(t(Locale::En, "pdf.timeout")));

    // The print runs on and writes, as both engines do.
    std::fs::write(print.file(), PDF).expect("the late print");
    assert!(done.send(Ok(())).is_err(), "nobody should be listening");
    assert_eq!(std::fs::read(&destination).expect("the old file"), OLD);
    drop(print);
    assert_eq!(std::fs::read(&destination).expect("the old file"), OLD);
    nothing_else_left(&folder, &destination);
}

#[test]
fn a_failed_print_leaves_the_destination_alone() {
    let (folder, destination) = scratch("failed");
    let staging = Arc::new(Staging::beside(&destination).expect("a staging folder"));
    let (done, answer) = mpsc::channel();
    // Half written, and still looking like a PDF from the front.
    std::fs::write(staging.file(), PDF).expect("a partial print");
    done.send(Err("the printer gave up".to_string()))
        .expect("the print's answer");

    let told = deliver(answer, PRINT_LIMIT, staging, &destination, Locale::En);

    assert_eq!(told, Err("the printer gave up".to_string()));
    assert_eq!(std::fs::read(&destination).expect("the old file"), OLD);
    nothing_else_left(&folder, &destination);
}

#[test]
fn output_that_is_not_a_pdf_never_replaces_the_destination() {
    let (folder, destination) = scratch("not-a-pdf");
    for (written, key) in [
        (&b""[..], "pdf.emptyFile"),
        (&b"<html>"[..], "pdf.invalidPdf"),
    ] {
        let staging = Arc::new(Staging::beside(&destination).expect("a staging folder"));
        let (done, answer) = mpsc::channel();
        std::fs::write(staging.file(), written).expect("the print");
        done.send(Ok(())).expect("the print's answer");

        let told = deliver(answer, PRINT_LIMIT, staging, &destination, Locale::En);

        assert_eq!(told, Err(t(Locale::En, key)));
        assert_eq!(std::fs::read(&destination).expect("the old file"), OLD);
    }
    nothing_else_left(&folder, &destination);
}

#[test]
fn each_print_gets_a_private_folder_of_its_own() {
    let (folder, destination) = scratch("folders");
    let first = Staging::beside(&destination).expect("the first print's folder");
    let second = Staging::beside(&destination).expect("a retry's folder, the first still there");

    assert_ne!(first.file(), second.file());
    assert_ne!(first.file(), destination);
    assert_eq!(first.file().file_name(), destination.file_name());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&first.folder)
            .expect("the folder")
            .permissions()
            .mode();
        assert_eq!(mode & 0o077, 0, "nobody else should get into it");
    }
    drop((first, second));
    nothing_else_left(&folder, &destination);
}
