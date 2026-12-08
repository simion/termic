#![allow(dead_code)] // off for now: see the note at its old install site in lib.rs
//! Terminals readable by other apps, on demand.
//!
//! A terminal draws its text as pixels, so an assistive app (VoiceOver, an
//! automation tool, an agent driving the Mac) sees nothing of it. xterm's
//! screen-reader mode mirrors the rows as text, at a cost, so the webview
//! turns it on only once another app asks for the accessibility tree:
//! VoiceOver running, or a client setting `AXEnhancedUserInterface` /
//! `AXManualAccessibility` on this app (what Chromium and Electron answer
//! to). The request is caught by overriding NSApplication's
//! `accessibilitySetValue:forAttribute:` on tao's application class.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

static REQUESTED: AtomicBool = AtomicBool::new(false);
static ON_REQUEST: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();

/// Whether another app has asked for the accessibility tree since launch.
pub fn requested() -> bool {
    REQUESTED.load(Ordering::SeqCst)
}

fn mark_requested(why: &str) {
    if !REQUESTED.swap(true, Ordering::SeqCst) {
        crate::dlog(&format!("[a11y] terminals exposed: {why}"));
        if let Some(f) = ON_REQUEST.get() {
            f();
        }
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use objc2::ffi;
    use objc2::msg_send;
    use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
    use objc2::sel;
    use objc2_foundation::NSString;
    use std::sync::OnceLock;

    const ATTRS: [&str; 2] = ["AXEnhancedUserInterface", "AXManualAccessibility"];

    static SUPER_SET: OnceLock<Imp> = OnceLock::new();
    static SUPER_SETTABLE: OnceLock<Imp> = OnceLock::new();

    unsafe fn is_ours(attr: *mut AnyObject) -> bool {
        if attr.is_null() {
            return false;
        }
        let s: *mut NSString = attr.cast();
        ATTRS.iter().any(|a| (*s).to_string() == *a)
    }

    unsafe extern "C-unwind" fn set_value(this: *mut AnyObject, cmd: Sel, value: *mut AnyObject, attr: *mut AnyObject) {
        if is_ours(attr) && !value.is_null() {
            let on: Bool = msg_send![value, boolValue];
            if on.as_bool() {
                super::mark_requested("an app asked for the accessibility tree");
            }
        }
        if let Some(imp) = SUPER_SET.get() {
            let f: unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject, *mut AnyObject) = std::mem::transmute(*imp);
            f(this, cmd, value, attr);
        }
    }

    // Settable, or AppKit refuses the set before it reaches set_value.
    unsafe extern "C-unwind" fn is_settable(this: *mut AnyObject, cmd: Sel, attr: *mut AnyObject) -> Bool {
        if is_ours(attr) {
            return Bool::YES;
        }
        match SUPER_SETTABLE.get() {
            Some(imp) => {
                let f: unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> Bool = std::mem::transmute(*imp);
                f(this, cmd, attr)
            }
            None => Bool::NO,
        }
    }

    unsafe fn override_method(cls: *const AnyClass, sel: Sel, imp: Imp, keep: &OnceLock<Imp>) {
        let sup = ffi::class_getSuperclass(cls);
        let Some(inherited) = (if sup.is_null() { None } else { (*sup).instance_method(sel) }) else { return };
        let _ = keep.set(inherited.implementation());
        let types = ffi::method_getTypeEncoding(inherited);
        // Keeps the class's own override, if tao ever adds one, as the one to call.
        if let Some(own) = ffi::class_replaceMethod(cls as *mut AnyClass, sel, imp, types) {
            let _ = keep.set(own);
        }
    }

    /// Call on the main thread once NSApplication exists (RunEvent::Ready).
    pub fn install() {
        let Some(mtm) = objc2::MainThreadMarker::new() else { return };
        let app = objc2_app_kit::NSApplication::sharedApplication(mtm);
        let cls: *const AnyClass = (*app).class();
        unsafe {
            override_method(cls, sel!(accessibilitySetValue:forAttribute:), std::mem::transmute(set_value as unsafe extern "C-unwind" fn(_, _, _, _)), &SUPER_SET);
            override_method(cls, sel!(accessibilityIsAttributeSettable:), std::mem::transmute(is_settable as unsafe extern "C-unwind" fn(_, _, _) -> _), &SUPER_SETTABLE);
        }
        // VoiceOver reads without setting either attribute. Polled: it can
        // be turned on at any time, and the check is one property read.
        std::thread::spawn(|| loop {
            let on: Bool = unsafe {
                let Some(ws) = AnyClass::get(c"NSWorkspace") else { return };
                let shared: *mut AnyObject = msg_send![ws, sharedWorkspace];
                msg_send![shared, isVoiceOverEnabled]
            };
            if on.as_bool() {
                super::mark_requested("VoiceOver is on");
                return;
            }
            std::thread::sleep(std::time::Duration::from_secs(2));
        });
    }
}

/// Watch for another app asking; `on_request` runs once, the first time.
pub fn install(on_request: impl Fn() + Send + Sync + 'static) {
    let _ = ON_REQUEST.set(Box::new(on_request));
    #[cfg(target_os = "macos")]
    mac::install();
}

#[tauri::command]
pub fn accessibility_requested() -> bool {
    requested()
}
