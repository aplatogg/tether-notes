use std::fs;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

const MAIN_LABEL: &str = "main";
const MINI_LABEL: &str = "mini";
const MAX_LOCAL_BACKUP_BYTES: usize = 50 * 1024 * 1024;
static BACKUP_TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

fn write_atomic_file(target: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    let seq = BACKUP_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("backup.json");
    let tmp_path = target.with_file_name(format!(".{file_name}.{pid}.{seq}.tmp"));

    fs::write(&tmp_path, bytes)
        .map_err(|err| format!("failed to write temporary backup file: {err}"))?;
    let finalize = fs::rename(&tmp_path, target)
        .or_else(|_| fs::copy(&tmp_path, target).map(|_| ()));
    let _ = fs::remove_file(&tmp_path);
    finalize.map_err(|err| format!("failed to finalize backup file: {err}"))
}

fn is_valid_yyyy_mm_dd(date_part: &str) -> bool {
    if date_part.len() != 10 {
        return false;
    }
    let bytes = date_part.as_bytes();
    bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
}

fn is_allowed_daily_backup_name(name: &str, suffix: &str) -> bool {
    let expected_tail = format!("{suffix}.json");
    let expected_len = "tether-notes-".len() + 10 + expected_tail.len();
    if name.len() != expected_len
        || !name.starts_with("tether-notes-")
        || !name.ends_with(&expected_tail)
    {
        return false;
    }
    let date_part = &name["tether-notes-".len()..name.len() - expected_tail.len()];
    is_valid_yyyy_mm_dd(date_part)
}

fn prune_daily_backups(backup_dir: &std::path::Path, suffix: &str, keep: usize) {
    let Ok(entries) = fs::read_dir(backup_dir) else {
        return;
    };
    let mut daily_files: Vec<(String, std::path::PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_str()?.to_string();
            if is_allowed_daily_backup_name(&name, suffix) {
                Some((name, entry.path()))
            } else {
                None
            }
        })
        .collect();
    daily_files.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in daily_files.into_iter().skip(keep) {
        let _ = fs::remove_file(path);
    }
}

#[tauri::command]
fn save_local_backup(
    app: tauri::AppHandle,
    payload: String,
    date_stamp: Option<String>,
    account_scope: Option<String>,
) -> Result<String, String> {
    if payload.len() > MAX_LOCAL_BACKUP_BYTES {
        return Err(format!(
            "backup payload exceeds maximum size ({} bytes)",
            MAX_LOCAL_BACKUP_BYTES
        ));
    }
    // Resolves to %LOCALAPPDATA%\com.tethernotes.app\backups on Windows (C:\Users\<User>\AppData\Local\com.tethernotes.app\backups)
    let base_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|err| format!("failed to resolve app_local_data_dir: {err}"))?;
    let backup_dir = base_dir.join("backups");
    fs::create_dir_all(&backup_dir)
        .map_err(|err| format!("failed to create backup directory: {err}"))?;

    let safe_scope: String = account_scope
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(16)
        .collect();
    let suffix = if safe_scope.is_empty() {
        String::new()
    } else {
        format!("-{safe_scope}")
    };

    let live_path = backup_dir.join(format!("tether-notes-live{suffix}.json"));
    write_atomic_file(&live_path, payload.as_bytes())?;

    if let Some(raw_date) = date_stamp {
        let trimmed = raw_date.trim();
        if is_valid_yyyy_mm_dd(trimmed) {
            let daily_path = backup_dir.join(format!("tether-notes-{trimmed}{suffix}.json"));
            write_atomic_file(&daily_path, payload.as_bytes())?;
            prune_daily_backups(&backup_dir, &suffix, 14);
        }
    }

    Ok(live_path.to_string_lossy().into_owned())
}

#[tauri::command]
fn clear_local_backups(
    app: tauri::AppHandle,
    account_scope: Option<String>,
) -> Result<(), String> {
    let safe_scope: String = account_scope
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(16)
        .collect();
    if safe_scope.is_empty() {
        return Ok(());
    }
    let suffix = format!("-{safe_scope}.json");
    let base_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|err| format!("failed to resolve app_local_data_dir: {err}"))?;
    let backup_dir = base_dir.join("backups");
    let Ok(entries) = fs::read_dir(&backup_dir) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        if let Some(name) = entry.file_name().to_str() {
            if name.starts_with("tether-notes-") && name.ends_with(&suffix) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    Ok(())
}

const MAX_CLIPBOARD_BYTES: usize = 4 * 1024 * 1024;

#[cfg(target_os = "windows")]
mod win_clipboard {
    use std::ffi::c_void;
    use std::ptr;
    use std::thread;
    use std::time::Duration;

    const CF_UNICODETEXT: u32 = 13;
    const GMEM_MOVEABLE: u32 = 0x0002;

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hwnd_new_owner: isize) -> i32;
        fn EmptyClipboard() -> i32;
        fn GetClipboardData(format: u32) -> *mut c_void;
        fn SetClipboardData(format: u32, mem: *mut c_void) -> *mut c_void;
        fn CloseClipboard() -> i32;
        fn RegisterClipboardFormatW(format_name: *const u16) -> u32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalAlloc(flags: u32, bytes: usize) -> *mut c_void;
        fn GlobalLock(mem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(mem: *mut c_void) -> i32;
        fn GlobalSize(mem: *mut c_void) -> usize;
        fn GlobalFree(mem: *mut c_void) -> *mut c_void;
    }

    fn read_global_bytes(format: u32) -> Option<Vec<u8>> {
        if format == 0 {
            return None;
        }
        unsafe {
            let handle = GetClipboardData(format);
            if handle.is_null() {
                return None;
            }
            let size = GlobalSize(handle);
            if size == 0 || size > super::MAX_CLIPBOARD_BYTES {
                return None;
            }
            let ptr = GlobalLock(handle);
            if ptr.is_null() {
                return None;
            }
            let mut out = vec![0u8; size];
            ptr::copy_nonoverlapping(ptr as *const u8, out.as_mut_ptr(), size);
            GlobalUnlock(handle);
            Some(out)
        }
    }

    fn set_global_bytes(format: u32, bytes: &[u8]) -> Result<(), String> {
        if format == 0 {
            return Err("invalid clipboard format".into());
        }
        unsafe {
            let handle = GlobalAlloc(GMEM_MOVEABLE, bytes.len());
            if handle.is_null() {
                return Err("GlobalAlloc failed".into());
            }
            let ptr = GlobalLock(handle);
            if ptr.is_null() {
                GlobalFree(handle);
                return Err("GlobalLock failed".into());
            }
            ptr::copy_nonoverlapping(bytes.as_ptr(), ptr as *mut u8, bytes.len());
            GlobalUnlock(handle);
            if SetClipboardData(format, handle).is_null() {
                GlobalFree(handle);
                return Err(format!("SetClipboardData({format}) failed"));
            }
        }
        Ok(())
    }

    fn register_format(name: &str) -> u32 {
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe { RegisterClipboardFormatW(wide.as_ptr()) }
    }

    fn to_crlf(text: &str) -> String {
        let mut out = String::with_capacity(text.len() + 16);
        let bytes = text.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'\r' {
                out.push('\r');
                if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                    out.push('\n');
                    i += 2;
                    continue;
                }
                out.push('\n');
                i += 1;
            } else if bytes[i] == b'\n' {
                out.push_str("\r\n");
                i += 1;
            } else {
                let ch = text[i..].chars().next().unwrap();
                out.push(ch);
                i += ch.len_utf8();
            }
        }
        out
    }

    fn build_cf_html(fragment: &str) -> Vec<u8> {
        let header_template = "Version:0.9\r\nStartHTML:0000000000\r\nEndHTML:0000000000\r\nStartFragment:0000000000\r\nEndFragment:0000000000\r\n";
        let prefix = "<html><body>\r\n<!--StartFragment-->";
        let suffix = "<!--EndFragment-->\r\n</body></html>";

        let start_html = header_template.len();
        let start_fragment = start_html + prefix.len();
        let end_fragment = start_fragment + fragment.len();
        let end_html = end_fragment + suffix.len();

        let header = format!(
            "Version:0.9\r\nStartHTML:{start_html:010}\r\nEndHTML:{end_html:010}\r\nStartFragment:{start_fragment:010}\r\nEndFragment:{end_fragment:010}\r\n"
        );

        let mut payload = Vec::with_capacity(end_html + 1);
        payload.extend_from_slice(header.as_bytes());
        payload.extend_from_slice(prefix.as_bytes());
        payload.extend_from_slice(fragment.as_bytes());
        payload.extend_from_slice(suffix.as_bytes());
        payload.push(0);
        payload
    }

    pub fn write(hwnd: isize, text: &str, html: Option<&str>) -> Result<(), String> {
        let mut opened = false;
        for _ in 0..8 {
            if unsafe { OpenClipboard(hwnd) } != 0 {
                opened = true;
                break;
            }
            thread::sleep(Duration::from_millis(12));
        }
        if !opened {
            return Err("OpenClipboard failed after retries".into());
        }

        let result = (|| {
            let cf_html = register_format("HTML Format");
            let normalized = to_crlf(text);
            let utf16: Vec<u16> = normalized.encode_utf16().chain(std::iter::once(0)).collect();
            let utf16_bytes: Vec<u8> = utf16.iter().flat_map(|u| u.to_le_bytes()).collect();
            let same_existing_text = read_global_bytes(CF_UNICODETEXT)
                .map(|cur| {
                    let u16_units: Vec<u16> = cur
                        .chunks_exact(2)
                        .map(|c| u16::from_le_bytes([c[0], c[1]]))
                        .take_while(|&u| u != 0)
                        .collect();
                    let existing_str = String::from_utf16_lossy(&u16_units);
                    existing_str.split_whitespace().eq(text.split_whitespace())
                })
                .unwrap_or(false);
            let existing_pm_html = if html.is_some() && cf_html != 0 && same_existing_text {
                read_global_bytes(cf_html).filter(|bytes| {
                    String::from_utf8_lossy(bytes).contains("data-pm-slice")
                })
            } else {
                None
            };

            if unsafe { EmptyClipboard() } == 0 {
                return Err("EmptyClipboard failed".into());
            }

            set_global_bytes(CF_UNICODETEXT, &utf16_bytes)?;

            if let Some(pm_bytes) = existing_pm_html {
                if cf_html != 0 {
                    let _ = set_global_bytes(cf_html, &pm_bytes);
                }
            } else if let Some(fragment) = html {
                if !fragment.trim().is_empty() && cf_html != 0 {
                    let cf_html_bytes = build_cf_html(fragment);
                    let _ = set_global_bytes(cf_html, &cf_html_bytes);
                }
            }

            // Explicitly allow local Windows Clipboard History (Win+V) and
            // actively block uploading note contents to Microsoft Cloud Clipboard.
            let allow_dword = 1u32.to_le_bytes();
            let deny_dword = 0u32.to_le_bytes();
            let hist_fmt = register_format("CanIncludeInClipboardHistory");
            if hist_fmt != 0 {
                let _ = set_global_bytes(hist_fmt, &allow_dword);
            }
            let cloud_fmt = register_format("CanUploadToCloudClipboard");
            if cloud_fmt != 0 {
                let _ = set_global_bytes(cloud_fmt, &deny_dword);
            }

            Ok(())
        })();

        unsafe {
            CloseClipboard();
        }
        result
    }
}

#[tauri::command]
fn copy_to_clipboard(
    window: tauri::WebviewWindow,
    text: String,
    html: Option<String>,
) -> Result<(), String> {
    if text.len() > MAX_CLIPBOARD_BYTES {
        return Err("clipboard payload too large".into());
    }
    let safe_html = html
        .as_deref()
        .filter(|fragment| fragment.len() <= MAX_CLIPBOARD_BYTES);

    #[cfg(target_os = "windows")]
    {
        let hwnd = window
            .hwnd()
            .map(|h| h.0 as isize)
            .map_err(|err| format!("clipboard window handle unavailable: {err}"))?;
        win_clipboard::write(hwnd, &text, safe_html)
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, text, safe_html);
        Err("Desktop clipboard bridge is only available on Windows".into())
    }
}

fn is_safe_external_url(raw: &str) -> Option<tauri::Url> {
    if raw.len() > 4096 || raw.chars().any(|c| c.is_control()) {
        return None;
    }
    let parsed = tauri::Url::parse(raw).ok()?;
    match parsed.scheme() {
        "https" | "http" => {
            let host = parsed.host_str()?;
            if host.eq_ignore_ascii_case("tauri.localhost")
                || host.eq_ignore_ascii_case("ipc.localhost")
            {
                return None;
            }
            Some(parsed)
        }
        "mailto" => Some(parsed),
        _ => None,
    }
}

fn open_in_os_browser(url: &tauri::Url) -> Result<(), String> {
    let serialized = url.as_str();
    if serialized.chars().any(|c| c.is_control() || c == '"') {
        return Err("refusing URL with control or quote characters".into());
    }

    #[cfg(target_os = "windows")]
    {
        #[link(name = "shell32")]
        extern "system" {
            fn ShellExecuteW(
                hwnd: isize,
                lp_operation: *const u16,
                lp_file: *const u16,
                lp_parameters: *const u16,
                lp_directory: *const u16,
                n_show_cmd: i32,
            ) -> isize;
        }
        let op: Vec<u16> = "open\0".encode_utf16().collect();
        let target: Vec<u16> = serialized.encode_utf16().chain(std::iter::once(0)).collect();
        let rc = unsafe {
            ShellExecuteW(
                0,
                op.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1, // SW_SHOWNORMAL
            )
        };
        if rc <= 32 {
            return Err(format!("ShellExecuteW failed with code {rc}"));
        }
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(serialized)
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(serialized)
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
}

#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let parsed = is_safe_external_url(url.trim())
        .ok_or_else(|| "Only http(s) and mailto external URLs are permitted".to_string())?;
    open_in_os_browser(&parsed)
}

fn toggle_mini(app: &tauri::AppHandle) {
    if app.get_webview_window(MINI_LABEL).is_none() {
        let _ = create_mini_window(app);
    }
    let Some(window) = app.get_webview_window(MINI_LABEL) else {
        return;
    };

    if window.is_visible().unwrap_or(false) {
        let _ = window.hide();
    } else {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn is_allowed_webview_url(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" | "asset" => true,
        "about" => url.path() == "blank",
        "blob" => {
            let inner = url.path();
            inner.starts_with("http://tauri.localhost/")
                || inner.starts_with("https://tauri.localhost/")
                || inner.starts_with("tauri://")
                || (cfg!(debug_assertions)
                    && (inner.starts_with("http://localhost:3000/")
                        || inner.starts_with("http://127.0.0.1:3000/")))
        }
        "http" | "https" => match url.host_str() {
            Some("tauri.localhost") => true,
            #[cfg(debug_assertions)]
            Some("localhost" | "127.0.0.1") if url.scheme() == "http" && url.port() == Some(3000) => {
                true
            }
            _ => false,
        },
        _ => false,
    }
}

fn handle_webview_navigation(url: &tauri::Url) -> bool {
    if is_allowed_webview_url(url) {
        return true;
    }
    if is_safe_external_url(url.as_str()).is_some() {
        let _ = open_in_os_browser(url);
    }
    false
}

fn create_mini_window(app: &tauri::AppHandle) -> tauri::Result<()> {
    if app.get_webview_window(MINI_LABEL).is_some() {
        return Ok(());
    }

    WebviewWindowBuilder::new(app, MINI_LABEL, WebviewUrl::App("mini/".into()))
        .title("Tether Notes — Quick capture")
        .inner_size(430.0, 320.0)
        .min_inner_size(360.0, 260.0)
        .resizable(true)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .shadow(true)
        .center()
        .on_navigation(|url| handle_webview_navigation(url))
        .build()?;

    Ok(())
}

#[tauri::command]
fn confirm_exit(app: tauri::AppHandle) {
    app.exit(0);
}

fn show_or_create_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_LABEL) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return;
    }

    match WebviewWindowBuilder::new(app, MAIN_LABEL, WebviewUrl::default())
        .title("Tether Notes")
        .inner_size(1280.0, 820.0)
        .min_inner_size(380.0, 520.0)
        .resizable(true)
        .center()
        .decorations(true)
        .on_navigation(|url| handle_webview_navigation(url))
        .build()
    {
        Ok(window) => {
            let _ = window.show();
            let _ = window.set_focus();
        }
        Err(error) => {
            eprintln!("main window unavailable: {error}");
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_or_create_main_window(app);
        }))
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::CloseRequested { .. }) {
                if window.label() == MAIN_LABEL {
                    // Ask the frontend to flush any unsaved draft/encryption before exiting,
                    // with a 2s fallback so closing can never hang if the webview is unresponsive.
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = window.emit("tether://request-close", ());
                        let app_handle = window.app_handle().clone();
                        std::thread::spawn(move || {
                            std::thread::sleep(std::time::Duration::from_millis(2000));
                            app_handle.exit(0);
                        });
                    }
                } else if window.label() == MINI_LABEL {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    let is_mini_shortcut = shortcut.matches(
                        Modifiers::CONTROL | Modifiers::ALT,
                        Code::KeyN,
                    );
                    if is_mini_shortcut {
                        toggle_mini(app);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            save_local_backup,
            clear_local_backups,
            copy_to_clipboard,
            open_external,
            confirm_exit
        ])
        .setup(|app| {
            show_or_create_main_window(app.handle());

            // The quick-capture ("mini") window is created lazily on first Ctrl+Alt+N
            // so startup does not spin up a hidden second SyncEngine + background poller.
            let shortcut = Shortcut::new(
                Some(Modifiers::CONTROL | Modifiers::ALT),
                Code::KeyN,
            );

            if let Err(error) = app.global_shortcut().register(shortcut) {
                eprintln!("global shortcut unavailable: {error}");
            }

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Tether Notes");
}


