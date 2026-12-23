//! Handing the live document to a printer, or to a file the reader picks.
//!
//! Four commands and three platform implementations of each shape: WebView2
//! on Windows, WebKitGTK on the Unix-likes, and a refusal everywhere else.
//! None of it has tests, because none of it can have them without a printer
//! and a webview -- which is why the decisions it makes about the sheet and
//! the margin live next door in `paper.rs`, where they are tested, why the
//! question put to the DevTools protocol and the reading of its answer live
//! in `devtools_pdf.rs`, and why the print harnesses went there rather than
//! here.

use crate::locale::{parse_locale, t, tf};
#[cfg(target_os = "windows")]
use crate::location::write_atomic_bytes;
use crate::location::{as_path, normalize_location, write_location, MAX_FILE_BYTES};

#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd"
))]
thread_local! {
    /// The WebKitGTK print in flight, on the thread that owns it.
    ///
    /// The 60-second wait gives up from another thread; the operation can
    /// only be cancelled from the main thread, so it is kept here for the
    /// cancellation to find. Left running, a timed-out print wrote its PDF
    /// later, without the metadata and bookmarks the command adds after a
    /// print it believes finished.
    static GTK_PRINT: std::cell::RefCell<Option<webkit2gtk::PrintOperation>> =
        const { std::cell::RefCell::new(None) };
}

// Only the two branches that pick a destination file need this, and neither
// is compiled on a platform without a PDF path. Left ungated it is an unused
// import there, which `-D warnings` makes fatal -- and macOS is the only job
// that would have said so.
#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd",
    target_os = "windows"
))]
use crate::location::normalize_path;
use std::path::Path;
#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd",
    target_os = "windows"
))]
use std::sync::mpsc;
use tauri_plugin_dialog::DialogExt;

// The GTK export path and the Windows print dialog both wait on a channel
// with a timeout, from a blocking thread rather than the async runtime's.
#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd",
    target_os = "windows"
))]
use std::time::Duration;

#[cfg(target_os = "windows")]
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2_16, COREWEBVIEW2_PRINT_DIALOG_KIND_BROWSER,
};
#[cfg(target_os = "windows")]
use windows::core::Interface;

// The two ways `export_pdf` prints on Windows, in a module of their own.
#[cfg(target_os = "windows")]
mod webview2;

const MAX_PDF_BYTES: u64 = 128 * 1024 * 1024;

/// Save raw PDF bytes from the Typst WASM compiler.
#[tauri::command]
pub fn write_pdf_bytes(
    app: tauri::AppHandle,
    pdf_bytes: Vec<u8>,
    default_name: String,
    locale: Option<String>,
) -> Result<(), String> {
    let loc = parse_locale(locale);
    let selected = app
        .dialog()
        .file()
        .set_file_name(default_name)
        .add_filter("PDF", &["pdf"])
        .blocking_save_file();
    let location = match selected {
        Some(location) => location,
        None => return Ok(()),
    };
    let location = normalize_location(loc, location)?;
    if let Some(parent) = as_path(&location).and_then(Path::parent) {
        if !parent.exists() {
            return Err(t(loc, "pdf.directoryMissing"));
        }
    }
    if pdf_bytes.len() as u64 > MAX_PDF_BYTES {
        return Err(tf(
            loc,
            "file.contentTooLarge",
            &(MAX_PDF_BYTES / (1024 * 1024)).to_string(),
        ));
    }
    // Validate before touching the selected destination so invalid output
    // can never overwrite an existing PDF.
    if pdf_bytes.len() < 5 || &pdf_bytes[..5] != b"%PDF-" {
        return Err(t(loc, "pdf.invalidPdf"));
    }
    write_location(&app, loc, &location, &pdf_bytes)
}

/// Save a self-contained HTML export produced by the frontend.
///
/// Returns whether a file was written: cancelling the dialog is a normal
/// outcome, not an error, and the caller must not claim success for it.
#[tauri::command]
pub fn write_html_file(
    app: tauri::AppHandle,
    html: String,
    default_name: String,
    locale: Option<String>,
) -> Result<bool, String> {
    let loc = parse_locale(locale);
    let selected = app
        .dialog()
        .file()
        .set_file_name(default_name)
        .add_filter("HTML", &["html"])
        .blocking_save_file();
    let location = match selected {
        Some(location) => location,
        None => return Ok(false),
    };
    let location = normalize_location(loc, location)?;
    if let Some(parent) = as_path(&location).and_then(Path::parent) {
        if !parent.exists() {
            return Err(t(loc, "file.directoryMissing"));
        }
    }
    if html.len() as u64 > MAX_FILE_BYTES {
        return Err(tf(
            loc,
            "file.contentTooLarge",
            &(MAX_FILE_BYTES / (1024 * 1024)).to_string(),
        ));
    }
    write_location(&app, loc, &location, html.as_bytes())?;
    Ok(true)
}

/// Open the native print dialog for the live webview.
///
/// Unlike `export_pdf`, nothing is saved to a file: the document is handed to
/// the OS print dialog so the user can pick a printer (or "Save as PDF").
/// Print what is on screen.
///
/// `paged` says whether the view already carries its own page boxes — the
/// paginated Document view and a Marp deck do. It reaches the GTK path only:
/// Windows opens WebView2's print dialog, where the margins are the person's
/// to choose, and macOS has no print path at all.
#[tauri::command]
pub async fn print_document(
    window: tauri::WebviewWindow,
    locale: Option<String>,
    paged: Option<bool>,
    paper: Option<String>,
) -> Result<(), String> {
    #[cfg(not(any(
        target_os = "linux",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "windows"
    )))]
    {
        let _ = (&window, paged, &paper);
        Err(t(parse_locale(locale), "pdf.notSupported"))
    }

    #[cfg(target_os = "windows")]
    {
        // `paged` and `paper` go unread here on purpose: this opens WebView2's
        // own print dialog, and both the margins and the sheet in it belong to
        // whoever is standing at it.
        let _ = (&locale, paged, &paper);
        let (tx, rx) = mpsc::channel::<Result<(), String>>();
        window
            .with_webview(move |webview| {
                let result = (|| -> Result<(), String> {
                    let core = unsafe { webview.controller().CoreWebView2() }
                        .map_err(|e| e.to_string())?;
                    let printer: ICoreWebView2_16 = core.cast().map_err(|e| e.to_string())?;
                    unsafe { printer.ShowPrintUI(COREWEBVIEW2_PRINT_DIALOG_KIND_BROWSER) }
                        .map_err(|e| e.to_string())
                })();
                let _ = tx.send(result);
            })
            .map_err(|e| e.to_string())?;
        /*
         * The wait belongs on a blocking thread, as in the export paths
         * below: `recv()` inside an `async fn` parks one of the runtime's
         * workers for as long as the dialog is open, and parks it for good
         * if the window dies before the closure ever runs. The timeout
         * turns that into an error instead of a hung task, and a closed
         * channel is now a failure rather than the silent success
         * `unwrap_or(Ok(()))` used to report for a dialog nobody saw.
         */
        let completion =
            tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(Duration::from_secs(300)))
                .await
                .map_err(|e| e.to_string())?;
        completion.map_err(|_| t(parse_locale(locale), "pdf.timeout"))??;
        Ok(())
    }

    #[cfg(any(
        target_os = "linux",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd"
    ))]
    {
        let _ = &locale;
        window
            .with_webview(move |webview| {
                use webkit2gtk::{PrintOperationExt, SettingsExt, WebViewExt};
                let wv = webview.inner();
                if let Some(settings) = wv.settings() {
                    settings.set_print_backgrounds(true);
                }
                let print_settings = gtk::PrintSettings::new();
                let page_setup =
                    crate::paper::gtk_page_setup(None, paged.unwrap_or(true), paper.as_deref());
                let operation = webkit2gtk::PrintOperation::new(&wv);
                operation.set_print_settings(&print_settings);
                operation.set_page_setup(&page_setup);

                // `print()` is asynchronous: hold the operation until WebKitGTK
                // emits `finished` or `failed`, then drop it to avoid cycles.
                let keepalive = std::rc::Rc::new(std::cell::RefCell::new(Some(operation.clone())));
                let keepalive_failed = std::rc::Rc::clone(&keepalive);
                let keepalive_finished = std::rc::Rc::clone(&keepalive);
                operation.connect_failed(move |_, _| {
                    keepalive_failed.borrow_mut().take();
                });
                operation.connect_finished(move |_| {
                    keepalive_finished.borrow_mut().take();
                });
                operation.print();
            })
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

/// What the front-matter says about the document, for the PDF's information
/// dictionary: each field only when the document names it. `pdf_meta.rs`
/// writes it, on the platforms that have a PDF path; elsewhere the command
/// refuses before reading it, which is what the `allow` is for.
#[derive(Debug, Default, serde::Deserialize)]
#[cfg_attr(
    not(any(
        target_os = "linux",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "windows"
    )),
    allow(dead_code)
)]
pub struct PdfMeta {
    pub author: Option<String>,
    pub subject: Option<String>,
    pub keywords: Option<String>,
}

/// One of the Document view's headings, for the PDF's bookmarks: its level
/// (1–6), its text, its page (0 for the first) and how far down that page it
/// starts, as a fraction of the page's height. `pdf_outline.rs` writes them
/// where the engine wrote no outline of its own; elsewhere the command
/// refuses before reading them, which is what the `allow` is for.
#[derive(Debug, Clone, serde::Deserialize)]
#[cfg_attr(
    not(any(
        target_os = "linux",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "windows"
    )),
    allow(dead_code)
)]
pub struct PdfOutlineEntry {
    pub level: u8,
    pub title: String,
    pub page: u32,
    pub top: f64,
}

/// Print the live webview to a PDF the user picks.
///
/// `paged` is true when the preview is the paginated document view, which lays
/// out its own A4 pages complete with margins. Asking the printer for margins
/// on top of that insets every page twice and spills each one onto a second
/// sheet, so the export gains a blank page for every real one.
/*
 * Ten arguments, and clippy is right that it is a lot.
 *
 * They are not a parameter list, though: they are this command's IPC surface,
 * the object the frontend sends. Folding four of them into a `PageRequest`
 * struct would read better here and would change the shape of the message —
 * `{ page: { paged, width, height, paper } }` — for one caller and one command.
 * Worth doing when a second command wants the same group; not worth doing to
 * quiet a lint.
 */
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn export_pdf(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    default_name: String,
    locale: Option<String>,
    paged: Option<bool>,
    page_width: Option<f64>,
    page_height: Option<f64>,
    paper: Option<String>,
    meta: Option<PdfMeta>,
    outline: Option<Vec<PdfOutlineEntry>>,
) -> Result<(), String> {
    let loc = parse_locale(locale);
    // A caller that supplies both dimensions wants exactly that page — a Marp
    // slide — instead of the A4 the two platform paths otherwise impose.
    let custom_page = match (page_width, page_height) {
        (Some(w), Some(h)) if w > 0.0 && h > 0.0 => Some((w, h)),
        _ => None,
    };

    #[cfg(not(any(
        target_os = "linux",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "windows"
    )))]
    {
        let _ = (
            app,
            window,
            default_name,
            loc,
            paged,
            custom_page,
            paper,
            meta,
            outline,
        );
        Err(t(loc, "pdf.notSupported"))
    }

    /*
     * Windows. The DevTools protocol's Page.printToPDF first: it is the one
     * that writes the headings as bookmarks, with a structure tree and the
     * document's language, none of which `PrintToPdf` has a setting for. It
     * answers with the PDF, which is checked before anything touches the file
     * the reader picked. When it will not print, `PrintToPdf` prints the way
     * this always did — the same sheet and margin, without bookmarks — and
     * either way what landed on disk is checked last, as on the GTK path.
     */
    #[cfg(target_os = "windows")]
    {
        let path = {
            let selected = app
                .dialog()
                .file()
                .set_file_name(default_name)
                .add_filter("PDF", &["pdf"])
                .blocking_save_file();
            match selected {
                Some(path) => path.into_path().map_err(|e| e.to_string())?,
                None => return Ok(()),
            }
        };
        let path = normalize_path(loc, &path)?;
        if let Some(parent) = path.parent() {
            if !parent.exists() {
                return Err(t(loc, "pdf.directoryMissing"));
            }
        }

        let paged = paged.unwrap_or(true);
        let params = crate::devtools_pdf::print_params(custom_page, paged, paper.as_deref());
        match webview2::print_through_devtools(&window, params).await {
            // Atomic like every other destination write: ENOSPC mid-write
            // must not corrupt a PDF that was already there.
            Ok(pdf) => write_atomic_bytes(loc, &path, &pdf)?,
            Err(reason) => {
                eprintln!(
                    "the DevTools protocol did not print ({reason}); printing without bookmarks"
                );
                webview2::print_to_pdf(&window, &path, custom_page, paged, paper.as_deref(), loc)
                    .await?;
            }
        }

        let metadata = std::fs::metadata(&path).map_err(|e| e.to_string())?;
        if metadata.len() == 0 {
            return Err(t(loc, "pdf.emptyFile"));
        }
        let mut header = [0_u8; 5];
        let mut file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
        use std::io::Read;
        file.read_exact(&mut header).map_err(|e| e.to_string())?;
        if &header != b"%PDF-" {
            return Err(t(loc, "pdf.invalidPdf"));
        }
        // The front-matter's author, subject and keywords, which no engine
        // writes; left out, never failed, when they cannot be added.
        crate::pdf_meta::add_to_file(loc, &path, meta.as_ref());
        // The headings as bookmarks when `PrintToPdf` printed, which writes
        // none; the DevTools route's own outline is kept.
        crate::pdf_outline::add_to_file(loc, &path, outline.as_deref());
        Ok(())
    }

    #[cfg(any(
        target_os = "linux",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd"
    ))]
    {
        let path = {
            let selected = app
                .dialog()
                .file()
                .set_file_name(default_name)
                .add_filter("PDF", &["pdf"])
                .blocking_save_file();
            match selected {
                Some(path) => path.into_path().map_err(|e| e.to_string())?,
                None => return Ok(()),
            }
        };
        let path = normalize_path(loc, &path)?;
        if let Some(parent) = path.parent() {
            if !parent.exists() {
                return Err(t(loc, "pdf.directoryMissing"));
            }
        }
        /*
         * The double margin this used to warn about is gone. The page setup
         * below asks `pdf_margin_mm` for its margin — the same rule Windows
         * asks — so a document that already carries 2.5 cm inside every
         * `.pagedjs_page` is not margined a second time around them. What was
         * measured on Windows before that rule existed, 7 preview pages
         * arriving as 9, is what its unit tests now hold in place.
         *
         * The sheet itself is still unseen. Nobody on the project has run this
         * path and looked at the PDF that comes out: WebKitGTK is on no
         * machine here, and CI compiles this branch and starts the binary
         * without ever printing through it.
         */
        let url = url::Url::from_file_path(&path).map_err(|_| t(loc, "pdf.invalidPath"))?;
        let uri = url.as_str().to_string();
        let (result_tx, result_rx) = mpsc::channel::<Result<(), String>>();
        window
            .with_webview(move |webview| {
                use webkit2gtk::{PrintOperationExt, SettingsExt, WebViewExt};
                let wv = webview.inner();
                if let Some(settings) = wv.settings() {
                    settings.set_print_backgrounds(true);
                }
                let print_settings = gtk::PrintSettings::new();
                let printer = glib::dgettext(Some("gtk30"), "Print to File");
                print_settings.set_printer(&printer);
                print_settings.set("output-file-format", Some("pdf"));
                print_settings.set("output-uri", Some(uri.as_str()));
                let page_setup = crate::paper::gtk_page_setup(
                    custom_page,
                    paged.unwrap_or(true),
                    paper.as_deref(),
                );
                let operation = webkit2gtk::PrintOperation::new(&wv);
                operation.set_print_settings(&print_settings);
                operation.set_page_setup(&page_setup);
                GTK_PRINT.with(|slot| *slot.borrow_mut() = Some(operation.clone()));

                // `print()` is asynchronous: hold the operation until WebKitGTK
                // emits `finished` or `failed`, then drop it to avoid cycles.
                let keepalive = std::rc::Rc::new(std::cell::RefCell::new(Some(operation.clone())));
                let keepalive_failed = std::rc::Rc::clone(&keepalive);
                let keepalive_finished = std::rc::Rc::clone(&keepalive);
                let failed_tx = result_tx.clone();
                operation.connect_failed(move |_, err| {
                    keepalive_failed.borrow_mut().take();
                    GTK_PRINT.with(|slot| {
                        slot.borrow_mut().take();
                    });
                    let _ = failed_tx.send(Err(err.to_string()));
                });
                operation.connect_finished(move |_| {
                    keepalive_finished.borrow_mut().take();
                    GTK_PRINT.with(|slot| {
                        slot.borrow_mut().take();
                    });
                    let _ = result_tx.send(Ok(()));
                });
                operation.print();
            })
            .map_err(|e| e.to_string())?;
        let loc_clone = loc;
        let completion = tauri::async_runtime::spawn_blocking(move || {
            result_rx.recv_timeout(Duration::from_secs(60))
        })
        .await
        .map_err(|error| tf(loc_clone, "pdf.waitFailed", &error.to_string()))?;
        let result = match completion {
            Ok(result) => result,
            Err(_) => {
                // The wait gave up; the print must not outlive the command
                // that started it. The cancel runs on the main thread, the
                // only one allowed to touch the operation.
                gtk::glib::MainContext::default().invoke(|| {
                    GTK_PRINT.with(|slot| {
                        if let Some(operation) = slot.borrow_mut().take() {
                            // WebKitPrintOperation is a GtkPrintOperation in
                            // the GObject hierarchy; the safe wrapper exposes
                            // no cancel, so it goes through the one C call
                            // that does, on the pointer it already is.
                            use glib::translate::ToGlibPtr;
                            let ptr = ToGlibPtr::<
                                *mut webkit2gtk::ffi::WebKitPrintOperation,
                            >::to_glib_none(&operation)
                            .0;
                            unsafe {
                                gtk::ffi::gtk_print_operation_cancel(
                                    ptr as *mut gtk::ffi::GtkPrintOperation,
                                );
                            }
                        }
                    });
                });
                return Err(t(loc, "pdf.timeout"));
            }
        };
        result?;
        let metadata = std::fs::metadata(&path).map_err(|e| e.to_string())?;
        if metadata.len() == 0 {
            return Err(t(loc, "pdf.emptyFile"));
        }
        let mut header = [0_u8; 5];
        let mut file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
        use std::io::Read;
        file.read_exact(&mut header).map_err(|e| e.to_string())?;
        if &header != b"%PDF-" {
            return Err(t(loc, "pdf.invalidPdf"));
        }
        // The front-matter's author, subject and keywords, which no engine
        // writes; left out, never failed, when they cannot be added.
        crate::pdf_meta::add_to_file(loc, &path, meta.as_ref());
        // The headings as bookmarks, which WebKitGTK never writes.
        crate::pdf_outline::add_to_file(loc, &path, outline.as_deref());
        Ok(())
    }
}
