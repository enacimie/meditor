//! The WebKitGTK half of `export_pdf`: a print to a file, started on the main
//! thread and answered through a channel.

use super::staging::{delivered, Staging};
use crate::locale::{t, Locale};
use std::cell::RefCell;
use std::path::Path;
use std::rc::Rc;
use std::sync::mpsc::{self, Sender};
use std::sync::Arc;
use webkit2gtk::{PrintOperationExt, SettingsExt, WebViewExt};

/// Print the webview to `destination`, which is touched only if the print ends
/// well and in time; `staging.rs` says how.
pub(super) async fn print_to_pdf(
    window: &tauri::WebviewWindow,
    destination: &Path,
    custom_page: Option<(f64, f64)>,
    paged: bool,
    paper: Option<String>,
    loc: Locale,
) -> Result<(), String> {
    let staging = Arc::new(Staging::beside(destination).map_err(|e| e.to_string())?);
    let printing = Arc::clone(&staging);
    let (done, answer) = mpsc::channel();
    window
        .with_webview(move |webview| {
            let page_setup = crate::paper::gtk_page_setup(custom_page, paged, paper.as_deref());
            start(&webview.inner(), &page_setup, printing, done, loc);
        })
        .map_err(|e| e.to_string())?;
    delivered(answer, staging, destination, loc).await
}

/// Ask `view` to print into `staging`, and say on `done` how that went.
/// Returns at once: the print runs on the main loop, and nothing can stop it,
/// because WebKitGTK has no way to cancel one.
fn start(
    view: &webkit2gtk::WebView,
    page_setup: &gtk::PageSetup,
    staging: Arc<Staging>,
    done: Sender<Result<(), String>>,
    loc: Locale,
) {
    let Ok(url) = url::Url::from_file_path(staging.file()) else {
        let _ = done.send(Err(t(loc, "pdf.invalidPath")));
        return;
    };
    if let Some(settings) = view.settings() {
        settings.set_print_backgrounds(true);
    }
    let print_settings = gtk::PrintSettings::new();
    let printer = glib::dgettext(Some("gtk30"), "Print to File");
    print_settings.set_printer(&printer);
    print_settings.set("output-file-format", Some("pdf"));
    print_settings.set("output-uri", Some(url.as_str()));
    let operation = webkit2gtk::PrintOperation::new(view);
    operation.set_print_settings(&print_settings);
    operation.set_page_setup(page_setup);

    // `print()` is asynchronous: hold the operation, and the folder it writes
    // into, until `finished`, which follows `failed` too.
    let held = Rc::new(RefCell::new(Some((operation.clone(), staging))));
    let failed = done.clone();
    operation.connect_failed(move |_, error| {
        let _ = failed.send(Err(error.to_string()));
    });
    operation.connect_finished(move |_| {
        held.borrow_mut().take();
        // Read first by a command that already heard `failed`, and by nobody
        // once the command has given up.
        let _ = done.send(Ok(()));
    });
    operation.print();
}

#[cfg(all(test, target_os = "linux"))]
pub(crate) mod tests;
