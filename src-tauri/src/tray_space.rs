//! The menu-bar item's menu over another app's full-screen Space (macOS only).
//!
//! The symptom: with a full-screen app in front, a click on Termic's menu-bar
//! item highlights the icon and no menu appears. On a normal desktop it opens
//! fine. AppKit does open the menu (`menuWillOpen:` arrives), it is just out
//! of sight.
//!
//! The cause is inferred. On one Mac, the menu-bar items that failed there
//! all belonged to REGULAR apps (a Dock icon, as Termic has once its window
//! has been shown) and the ones that worked to ACCESSORY apps, five apps out
//! of five. Apple's developer forum (thread 85994, not reproduced here)
//! reports a status item's popover hidden over a full-screen app until its
//! app turned accessory, with a flip at the moment of opening not enough.
//!
//! So when the menu opens with Termic regular, not in front, no profile window
//! on the Space the person is on, and not every display showing an ordinary
//! desktop, this module dismisses that opening, holds the accessory policy,
//! and presents the menu again [`AGAIN_AFTER`] later through the item's own
//! button. The hold ends when that menu closes. On an ordinary desktop, on a
//! desktop that shows a Termic window, or with Termic in front, nothing
//! changes and the menu opens at once.
//!
//! "An ordinary desktop" is seen, not asked: macOS has no public call that
//! says a Space is full screen (`currentSystemPresentationOptions` reads 0
//! from here over another app's full screen). An ordinary desktop shows its
//! desktop picture, a window of the wallpaper agent below every app window;
//! a full-screen Space does not. See [`every_display_shows_its_desktop`].
//!
//! The evidence that this works: another Tauri app on the same Mac had the
//! same bug, and this hold (flip plus delayed re-presentation, together) made
//! its menu show over a full-screen app. Which half is necessary was not
//! separated. No automated test can see the menu bar: e2e never draws the
//! item (see `set_tray_visible`).
//!
//! The price, only over a full-screen app: the menu opens [`AGAIN_AFTER`]
//! late, and the Dock icon is gone while it is open.
//!
//! tray-icon owns the status item, REPLACES the menu's delegate on every
//! `set_menu`, and builds a new status item on every show, so [`attach`] has
//! to run after each: `build_tray`, `rebuild_tray_menu`, `tray_set_attention`
//! and `set_tray_visible` all call it.

use std::cell::{Cell, RefCell};
use std::time::{Duration, Instant};

use objc2::rc::Retained;
use objc2::runtime::{AnyObject, ProtocolObject, Sel};
use objc2::{define_class, msg_send, sel, ClassType, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSApplication, NSApplicationActivationPolicy, NSMenu, NSMenuDelegate, NSRunningApplication,
    NSStatusItem, NSWindow, NSWindowStyleMask,
};
use objc2_foundation::{NSArray, NSDictionary, NSNumber, NSObject, NSObjectProtocol, NSString};
use tauri::AppHandle;

use crate::dlog;

/// How long after the accessory policy is held the menu is presented again.
/// The policy reaches the window server in its own time, and presenting it in
/// the same turn shows nothing.
const AGAIN_AFTER: f64 = 0.3;
/// How long a menu presented again may take to open before the hold ends
/// anyway, so a menu that never opens cannot leave Termic without its Dock
/// icon.
const GIVE_UP_AFTER: f64 = 2.0;
/// How long the answer `menuNeedsUpdate:` worked out stays good for the
/// `menuWillOpen:` of the same opening. AppKit sends the two a few ms apart.
const SAME_OPENING: Duration = Duration::from_millis(500);

/// Whether this opening has to be dismissed and presented again under the
/// accessory policy. Pure, so the rule is unit-tested.
///
/// - `regular`: Termic currently has the regular policy (an accessory
///   Termic, as in a headless launch, already gets its menu shown).
/// - `active`: Termic is the frontmost app. Its menu shows then.
/// - `desktop_everywhere`: every display shows an ordinary desktop (see
///   [`every_display_shows_its_desktop`]). The menu shows there, so holding
///   would only cost the delay and a Dock icon blink on every click. Anything
///   short of seeing that holds.
/// - `window_here`: a Termic window is visible on the Space the person is on.
///   The menu shows then too, and that is the everyday case.
/// - `own_fullscreen`: a Termic window is in native full screen. Accessory
///   apps are not expected to own a full-screen Space, and flipping the policy
///   under one is untested, so that case keeps today's behaviour rather than
///   risk the window.
pub(crate) fn should_hold(
    regular: bool,
    active: bool,
    desktop_everywhere: bool,
    window_here: bool,
    own_fullscreen: bool,
) -> bool {
    regular && !active && !desktop_everywhere && !window_here && !own_fullscreen
}

/// What `menuNeedsUpdate:` answered: for which menu (its address), when,
/// and whether to hold.
pub(crate) type Asked = (usize, Instant, bool);

/// The answer `menuWillOpen:` may reuse instead of checking again, so one
/// click checks and logs once. Only `menuNeedsUpdate:`'s answer, only for
/// the same menu, and only for the opening it was worked out for (within
/// [`SAME_OPENING`]); `menuNeedsUpdate:` itself always checks afresh. Pure,
/// so unit-tested.
pub(crate) fn reused(asked: Option<Asked>, menu: usize, will_open: bool, now: Instant) -> Option<bool> {
    match asked {
        Some((for_menu, at, hold))
            if will_open && for_menu == menu && now.saturating_duration_since(at) < SAME_OPENING =>
        {
            Some(hold)
        }
        _ => None,
    }
}

/// One menu opening's path through the hold. A pure state machine, so its
/// rules are unit-tested; [`TrayMenuDelegate`] runs it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Turn {
    /// No hold: the menu opens as it is.
    #[default]
    Idle,
    /// The policy is held accessory and this opening was dismissed; it is
    /// presented again after [`AGAIN_AFTER`].
    Held,
    /// Presented again, not open yet.
    Again,
    /// Presented again and open.
    Shown,
}

/// What a move of the [`Turn`] asks the delegate to do.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Step {
    Nothing,
    /// Hold the accessory policy, dismiss this opening, present it again later.
    Hold,
    /// Dismiss this opening (AppKit asks twice per opening: `menuNeedsUpdate:`
    /// then `menuWillOpen:`).
    Dismiss,
    /// End the hold: back to the regular policy.
    Release,
}

impl Turn {
    /// The menu is about to open. `hold` is [`should_hold`]'s answer, which
    /// only matters for a fresh opening. `will_open`: this is
    /// `menuWillOpen:`, not `menuNeedsUpdate:`. Only that one counts the menu
    /// presented again as shown: an update whose tracking then ends without
    /// opening leaves the turn at `Again`, where the watchdog still ends the
    /// hold.
    pub(crate) fn opening(self, hold: bool, will_open: bool) -> (Turn, Step) {
        match self {
            Turn::Idle if hold => (Turn::Held, Step::Hold),
            Turn::Idle => (Turn::Idle, Step::Nothing),
            Turn::Held => (Turn::Held, Step::Dismiss),
            Turn::Again if will_open => (Turn::Shown, Step::Nothing),
            Turn::Again => (Turn::Again, Step::Nothing),
            Turn::Shown => (Turn::Shown, Step::Nothing),
        }
    }

    /// The menu closed. Only the menu presented again ends the hold; the
    /// dismissed opening's close is still waiting for its presentation.
    pub(crate) fn closed(self) -> (Turn, Step) {
        match self {
            Turn::Shown => (Turn::Idle, Step::Release),
            other => (other, Step::Nothing),
        }
    }

    /// [`AGAIN_AFTER`] passed: whether to present the menu again now.
    pub(crate) fn again(self) -> (Turn, bool) {
        match self {
            Turn::Held => (Turn::Again, true),
            other => (other, false),
        }
    }

    /// The watchdog after presenting again: a menu that never opened ends the
    /// hold anyway.
    pub(crate) fn gave_up(self) -> (Turn, Step) {
        match self {
            Turn::Again => (Turn::Idle, Step::Release),
            other => (other, Step::Nothing),
        }
    }

    /// A profile window came to the front: whatever the hold was waiting for,
    /// it is over. The backstop for a menu whose close never arrived, which
    /// would otherwise leave Termic without its Dock icon and its menus, and
    /// the turn stuck so that no later opening is ever held.
    pub(crate) fn window_focused(self) -> (Turn, Step) {
        match self {
            Turn::Idle => (Turn::Idle, Step::Nothing),
            _ => (Turn::Idle, Step::Release),
        }
    }
}

struct Ivars {
    app: AppHandle,
    turn: Cell<Turn>,
    /// Whether the hold changed the policy, and so owes the change back.
    flipped: Cell<bool>,
    /// What `menuNeedsUpdate:` answered for a fresh opening, for that
    /// opening's `menuWillOpen:` (see [`reused`]).
    asked: Cell<Option<Asked>>,
}

define_class!(
    // SAFETY:
    // - NSObject has no subclassing requirements.
    // - No Drop; the ivars drop with the object (it lives for the app's life).
    // - MainThreadOnly: AppKit sends a menu's delegate calls and
    //   performSelector:afterDelay: actions on the main thread.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "TermicTrayMenuDelegate"]
    #[ivars = Ivars]
    struct TrayMenuDelegate;

    // SAFETY: NSObjectProtocol has no requirements beyond NSObject's.
    unsafe impl NSObjectProtocol for TrayMenuDelegate {}

    // SAFETY: the protocol's selectors and signatures; each returns nothing.
    unsafe impl NSMenuDelegate for TrayMenuDelegate {
        #[unsafe(method(menuNeedsUpdate:))]
        fn menu_needs_update(&self, menu: &NSMenu) {
            self.opening(menu, false);
        }

        #[unsafe(method(menuWillOpen:))]
        fn menu_will_open(&self, menu: &NSMenu) {
            self.opening(menu, true);
        }

        #[unsafe(method(menuDidClose:))]
        fn menu_did_close(&self, _menu: &NSMenu) {
            self.ivars().asked.set(None);
            let (turn, step) = self.ivars().turn.get().closed();
            self.ivars().turn.set(turn);
            if step == Step::Release {
                self.release("menu closed");
            }
        }
    }

    impl TrayMenuDelegate {
        // SAFETY: our own selector for performSelector:withObject:afterDelay:
        // (`- (void)again:(id)sender`); the argument is nil and unused.
        #[unsafe(method(again:))]
        fn again(&self, _sender: Option<&AnyObject>) {
            let mtm = MainThreadMarker::from(self);
            let (turn, go) = self.ivars().turn.get().again();
            self.ivars().turn.set(turn);
            if !go {
                return;
            }
            // Take the button out of the slot before clicking: performClick
            // runs the menu's tracking loop inside this call, and a menu
            // rebuild during it (an attention push) re-enters `attach`.
            let button = ITEM.with(|slot| slot.borrow().as_ref().and_then(|item| item.button(mtm)));
            let Some(button) = button else {
                self.gave_up();
                return;
            };
            dlog("[tray] presenting the menu again under the accessory policy");
            // SAFETY: the status item's own button, retained here, on the main
            // thread; a nil sender is what a click by code passes. It is the
            // call tray-icon itself makes on a left click. The menu attached
            // to the item opens, and this returns once it has closed.
            unsafe { button.performClick(None) };
            if self.ivars().turn.get() == Turn::Again {
                self.later(sel!(giveUp:), GIVE_UP_AFTER);
            }
        }

        // SAFETY: as `again:` (`- (void)giveUp:(id)sender`).
        #[unsafe(method(giveUp:))]
        fn give_up(&self, _sender: Option<&AnyObject>) {
            self.gave_up();
        }
    }
);

impl TrayMenuDelegate {
    fn new(mtm: MainThreadMarker, app: AppHandle) -> Retained<Self> {
        let this = mtm.alloc::<Self>().set_ivars(Ivars {
            app,
            turn: Cell::new(Turn::Idle),
            flipped: Cell::new(false),
            asked: Cell::new(None),
        });
        // SAFETY: NSObject's designated initialiser, on an allocated instance
        // whose ivars are set.
        unsafe { msg_send![super(this), init] }
    }

    /// AppKit asks twice per opening: `menuNeedsUpdate:`, then
    /// `menuWillOpen:` (`will_open`). The second reuses the first's answer.
    fn opening(&self, menu: &NSMenu, will_open: bool) {
        let mtm = MainThreadMarker::from(self);
        let before = self.ivars().turn.get();
        let asked = self.ivars().asked.take();
        let menu_id = menu as *const NSMenu as usize;
        let hold = before == Turn::Idle
            && match reused(asked, menu_id, will_open, Instant::now()) {
                Some(hold) => hold,
                None => {
                    let hold = self.decide(mtm);
                    if !will_open {
                        self.ivars().asked.set(Some((menu_id, Instant::now(), hold)));
                    }
                    hold
                }
            };
        let (turn, step) = before.opening(hold, will_open);
        self.ivars().turn.set(turn);
        match step {
            Step::Hold => {
                let flipped = set_accessory(mtm, true);
                self.ivars().flipped.set(flipped);
                dlog(&format!(
                    "[tray] menu opened away from an ordinary desktop: accessory policy held (changed={flipped}), presenting again in {} ms",
                    (AGAIN_AFTER * 1000.0) as u32
                ));
                menu.cancelTrackingWithoutAnimation();
                self.cancel_timers();
                self.later(sel!(again:), AGAIN_AFTER);
            }
            Step::Dismiss => menu.cancelTrackingWithoutAnimation(),
            Step::Nothing | Step::Release => {}
        }
    }

    /// Whether a fresh opening has to be held: only worth asking about for a
    /// regular app that is not in front.
    fn decide(&self, mtm: MainThreadMarker) -> bool {
        let ns_app = NSApplication::sharedApplication(mtm);
        let regular = ns_app.activationPolicy() == NSApplicationActivationPolicy::Regular;
        let active = ns_app.isActive();
        if !regular || active {
            return false;
        }
        let (here, fullscreen) = windows_state(&self.ivars().app);
        let started = Instant::now();
        let (desktop, seen) = every_display_shows_its_desktop();
        let took = started.elapsed().as_micros();
        let hold = should_hold(regular, active, desktop, here, fullscreen);
        dlog(&format!(
            "[tray] menu opened with Termic behind: {seen}, desktop_everywhere={desktop} ({took} us), window_here={here}, own_full_screen={fullscreen}, hold={hold}"
        ));
        hold
    }

    fn window_focused(&self) {
        self.ivars().asked.set(None);
        let (turn, step) = self.ivars().turn.get().window_focused();
        self.ivars().turn.set(turn);
        // `flipped` still set while idle: a restore that failed; try again.
        if step == Step::Release || self.ivars().flipped.get() {
            self.release("a Termic window came to the front");
        }
    }

    fn gave_up(&self) {
        let (turn, step) = self.ivars().turn.get().gave_up();
        self.ivars().turn.set(turn);
        if step == Step::Release {
            self.release("menu never opened");
        }
    }

    fn release(&self, why: &str) {
        let mtm = MainThreadMarker::from(self);
        // A timer still pending belongs to this hold; it must not act on the
        // next one.
        self.cancel_timers();
        if self.ivars().flipped.get() {
            set_accessory(mtm, false);
            let back = NSApplication::sharedApplication(mtm).activationPolicy()
                == NSApplicationActivationPolicy::Regular;
            if !back {
                // Keep `flipped`, so the next profile window focus retries.
                dlog(&format!("[tray] hold ended ({why}) but the regular policy did not come back"));
                return;
            }
            self.ivars().flipped.set(false);
        }
        dlog(&format!("[tray] hold ended ({why}): regular policy again"));
    }

    /// Drops every `again:` and `giveUp:` this object still has pending.
    fn cancel_timers(&self) {
        // SAFETY: NSObject's class method
        // cancelPreviousPerformRequestsWithTarget:, on the main thread whose
        // run loop holds the requests; it returns nothing.
        unsafe {
            let _: () = msg_send![NSObject::class(), cancelPreviousPerformRequestsWithTarget: self];
        }
    }

    /// Sends `action` to this object `secs` from now, on the main thread in the
    /// run loop's default mode, so after the menu's own tracking has ended.
    fn later(&self, action: Sel, secs: f64) {
        // SAFETY: NSObject's performSelector:withObject:afterDelay:. The run
        // loop retains the target until it sends the action; the action is one
        // of this class's own methods taking one object (nil) and returning
        // nothing.
        unsafe {
            let _: () = msg_send![self, performSelector: action, withObject: None::<&AnyObject>, afterDelay: secs];
        }
    }
}

/// Sets the activation policy through AppKit, so it has landed before the
/// next line runs whatever thread Tauri's own call would route through.
/// Returns whether it changed.
fn set_accessory(mtm: MainThreadMarker, accessory: bool) -> bool {
    let ns_app = NSApplication::sharedApplication(mtm);
    let want = if accessory {
        NSApplicationActivationPolicy::Accessory
    } else {
        NSApplicationActivationPolicy::Regular
    };
    if ns_app.activationPolicy() == want {
        return false;
    }
    ns_app.setActivationPolicy(want)
}

/// Whether any profile window is visible on the active Space, and whether any
/// is in native full screen. Main thread.
///
/// Profile windows only. The "needs you" panel joins every Space, full-screen
/// ones included, so counting it would call every Space "here" and skip the
/// hold exactly while agents are waiting, which is when the menu gets
/// clicked.
fn windows_state(app: &AppHandle) -> (bool, bool) {
    let mut here = false;
    let mut fullscreen = false;
    for window in crate::profile_windows(app) {
        let Ok(ptr) = window.ns_window() else { continue };
        if ptr.is_null() {
            continue;
        }
        // SAFETY: Tauri's NSWindow for a window it still holds, read on the
        // main thread and not kept past this call.
        let ns_window: &NSWindow = unsafe { &*ptr.cast::<NSWindow>() };
        if ns_window.isVisible() && ns_window.isOnActiveSpace() {
            here = true;
        }
        if ns_window.styleMask().contains(NSWindowStyleMask::FullScreen) {
            fullscreen = true;
        }
    }
    (here, fullscreen)
}

/// The wallpaper agent's bundle id. Matched by bundle id, not by owner name:
/// owner names are localized.
const WALLPAPER_AGENT: &str = "com.apple.wallpaper.agent";

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct CGRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> *mut AnyObject;
    fn CGGetActiveDisplayList(max: u32, displays: *mut u32, count: *mut u32) -> i32;
    fn CGDisplayBounds(display: u32) -> CGRect;
}

/// `kCGWindowListOptionOnScreenOnly`: windows on the Spaces being shown now.
const ON_SCREEN_ONLY: u32 = 1;

/// Whether every display shows an ordinary desktop, read from the window
/// list: a window of the wallpaper agent, below every app window, on screen
/// and covering that display. A full-screen Space has none. Also returns
/// what it saw, for the log.
///
/// Only a positive sighting on every display says "ordinary". No window
/// list, no display list, or a macOS where something else draws the desktop
/// picture all answer `false`, which holds: the behaviour that was tested
/// over a full-screen app, at the cost of a delay. A wrong `true` would be the
/// bug back.
///
/// Reads window layers, owners and bounds only, which need no screen
/// recording permission (window titles would).
fn every_display_shows_its_desktop() -> (bool, String) {
    let mut ids = [0u32; 16];
    let mut count = 0u32;
    // SAFETY: a buffer of `ids.len()` display ids and a count to fill.
    let err = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) };
    if err != 0 || count == 0 {
        return (false, format!("no display list (error {err})"));
    }
    if count as usize >= ids.len() {
        // Maybe more displays than the buffer holds; one left out could be
        // the full-screen one.
        return (false, format!("{count} displays or more"));
    }
    let displays: Vec<CGRect> = ids[..count as usize]
        .iter()
        // SAFETY: a display id the call above just returned.
        .map(|&id| unsafe { CGDisplayBounds(id) })
        .collect();

    // SAFETY: a Copy-rule CFArrayRef of CFDictionaryRef, toll-free bridged to
    // NSArray of NSDictionary, owned by us (+1), so `from_raw` takes it over.
    // Null when the window server cannot be reached.
    let list = unsafe { CGWindowListCopyWindowInfo(ON_SCREEN_ONLY, 0) };
    let Some(list) = (unsafe { Retained::<NSArray<NSDictionary<NSString, AnyObject>>>::from_raw(list.cast()) })
    else {
        return (false, "no window list".into());
    };
    let number = |dict: &NSDictionary<NSString, AnyObject>, key: &str| -> Option<Retained<NSNumber>> {
        dict.objectForKey(&NSString::from_str(key))?.downcast::<NSNumber>().ok()
    };
    let mut wallpapers: Vec<CGRect> = Vec::new();
    for window in list.iter() {
        // App windows sit at layer 0 and up; the desktop picture far below.
        let Some(layer) = number(&window, "kCGWindowLayer") else { continue };
        if layer.intValue() >= 0 {
            continue;
        }
        let Some(pid) = number(&window, "kCGWindowOwnerPID") else { continue };
        let owner = NSRunningApplication::runningApplicationWithProcessIdentifier(pid.intValue())
            .and_then(|app| app.bundleIdentifier());
        if owner.map(|id| id.to_string()).as_deref() != Some(WALLPAPER_AGENT) {
            continue;
        }
        let Some(bounds) = window
            .objectForKey(&NSString::from_str("kCGWindowBounds"))
            .and_then(|b| b.downcast::<NSDictionary>().ok())
        else {
            continue;
        };
        // SAFETY: kCGWindowBounds is a dictionary of NSString to NSNumber.
        let bounds: Retained<NSDictionary<NSString, AnyObject>> = unsafe { Retained::cast_unchecked(bounds) };
        let field = |key: &str| number(&bounds, key).map(|n| n.doubleValue());
        if let (Some(x), Some(y), Some(width), Some(height)) =
            (field("X"), field("Y"), field("Width"), field("Height"))
        {
            wallpapers.push(CGRect { x, y, width, height });
        }
    }
    let covers = |d: &CGRect, w: &CGRect| {
        (d.x - w.x).abs() < 1.0
            && (d.y - w.y).abs() < 1.0
            && (d.width - w.width).abs() < 1.0
            && (d.height - w.height).abs() < 1.0
    };
    let shown = displays.iter().filter(|d| wallpapers.iter().any(|w| covers(d, w))).count();
    let rect = |r: &CGRect| format!("{},{} {}x{}", r.x, r.y, r.width, r.height);
    let seen = format!(
        "displays [{}], desktop pictures on screen [{}]",
        displays.iter().map(rect).collect::<Vec<_>>().join("; "),
        wallpapers.iter().map(rect).collect::<Vec<_>>().join("; ")
    );
    (shown == displays.len(), seen)
}

thread_local! {
    /// The one delegate, for the app's life: a menu holds its delegate weakly,
    /// and the hold's state has to survive a menu rebuilt mid-hold.
    static DELEGATE: RefCell<Option<Retained<TrayMenuDelegate>>> = const { RefCell::new(None) };
    /// The status item, whose button presents the menu again.
    static ITEM: RefCell<Option<Retained<NSStatusItem>>> = const { RefCell::new(None) };
}

/// Puts the hold's delegate on the menu-bar item's current menu. Call it after
/// building the tray, after EVERY `set_menu` (tray-icon resets the menu's
/// delegate each time) and after `set_visible` (tray-icon drops the status
/// item on hide and builds a new one on show). Any thread: it runs on the
/// main thread, in place when already there.
pub(crate) fn attach(app: &AppHandle) {
    let Some(tray) = app.tray_by_id("main") else { return };
    let app = app.clone();
    let _ = tray.with_inner_tray_icon(move |inner| {
        let Some(mtm) = MainThreadMarker::new() else { return };
        let Some(item) = inner.ns_status_item() else {
            // Hidden: no item to click. Never keep a removed one.
            ITEM.with(|slot| *slot.borrow_mut() = None);
            return;
        };
        let Some(menu) = item.menu(mtm) else { return };
        let delegate = DELEGATE.with(|slot| {
            slot.borrow_mut()
                .get_or_insert_with(|| TrayMenuDelegate::new(mtm, app))
                .clone()
        });
        menu.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        // An answer worked out for the menu this one replaces is not this
        // menu's.
        delegate.ivars().asked.set(None);
        ITEM.with(|slot| *slot.borrow_mut() = Some(item));
    });
}

/// A profile window gained focus. Ends a hold that is still on (see
/// [`Turn::window_focused`]). Main thread: window events are delivered there.
pub(crate) fn window_focused() {
    if MainThreadMarker::new().is_none() {
        return;
    }
    let delegate = DELEGATE.with(|slot| slot.borrow().clone());
    if let Some(delegate) = delegate {
        delegate.window_focused();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn holds_only_for_a_regular_app_away_from_an_ordinary_desktop() {
        assert!(should_hold(true, false, false, false, false), "the bug: regular, behind, over a full-screen app");
        assert!(!should_hold(false, false, false, false, false), "an accessory Termic already gets its menu shown");
        assert!(!should_hold(true, true, false, false, false), "Termic in front: its menu shows");
        assert!(!should_hold(true, false, false, true, false), "a Termic window on this Space: its menu shows");
        assert!(!should_hold(true, false, false, false, true), "a full-screen Termic window keeps today's behaviour");
    }

    #[test]
    fn menu_will_open_reuses_the_answer_for_its_own_opening_only() {
        let t0 = Instant::now();
        let just = t0 + Duration::from_millis(3);
        let late = t0 + SAME_OPENING + Duration::from_millis(1);
        let (a, b) = (0x1000, 0x2000);
        // The pair for one click: the second call reuses either answer.
        assert_eq!(reused(Some((a, t0, false)), a, true, just), Some(false));
        assert_eq!(reused(Some((a, t0, true)), a, true, just), Some(true));
        // menuNeedsUpdate: always checks afresh.
        assert_eq!(reused(Some((a, t0, false)), a, false, just), None);
        // Nothing asked, another menu, or an earlier opening: check again.
        assert_eq!(reused(None, a, true, just), None);
        assert_eq!(reused(Some((a, t0, false)), b, true, just), None);
        assert_eq!(reused(Some((a, t0, false)), a, true, late), None);
    }

    #[test]
    fn a_presentation_that_updates_but_never_opens_is_still_given_up() {
        let (t, _) = Turn::Idle.opening(true, false);
        let (t, _) = t.again();
        // menuNeedsUpdate: alone, then tracking ends without opening.
        let (t, s) = t.opening(true, false);
        assert_eq!((t, s), (Turn::Again, Step::Nothing));
        assert_eq!(t.closed(), (Turn::Again, Step::Nothing));
        assert_eq!(t.gave_up(), (Turn::Idle, Step::Release));
    }

    #[test]
    fn an_ordinary_desktop_is_never_held() {
        // Windowless (or with its windows on another Space) and behind an
        // ordinary app: the menu shows, so no delay and no Dock icon blink.
        assert!(!should_hold(true, false, true, false, false));
        assert!(!should_hold(true, false, true, true, false));
        assert!(!should_hold(true, false, true, false, true));
    }

    #[test]
    fn an_opening_away_is_dismissed_once_and_presented_again() {
        let (t, s) = Turn::Idle.opening(true, false);
        assert_eq!((t, s), (Turn::Held, Step::Hold));
        // AppKit's second call for the same opening only dismisses it again.
        let (t, s) = t.opening(true, true);
        assert_eq!((t, s), (Turn::Held, Step::Dismiss));
        // The dismissed opening's close must not end the hold.
        let (t, s) = t.closed();
        assert_eq!((t, s), (Turn::Held, Step::Nothing));
        let (t, go) = t.again();
        assert_eq!((t, go), (Turn::Again, true));
        // Presented again: it opens, whatever the windows say now, and counts
        // as shown at menuWillOpen:, not before.
        let (t, s) = t.opening(true, false);
        assert_eq!((t, s), (Turn::Again, Step::Nothing));
        let (t, s) = t.opening(true, true);
        assert_eq!((t, s), (Turn::Shown, Step::Nothing));
        let (t, s) = t.opening(false, true);
        assert_eq!((t, s), (Turn::Shown, Step::Nothing));
        // Its close ends the hold.
        let (t, s) = t.closed();
        assert_eq!((t, s), (Turn::Idle, Step::Release));
    }

    #[test]
    fn an_opening_at_home_changes_nothing() {
        assert_eq!(Turn::Idle.opening(false, true), (Turn::Idle, Step::Nothing));
        assert_eq!(Turn::Idle.closed(), (Turn::Idle, Step::Nothing));
        assert_eq!(Turn::Idle.again(), (Turn::Idle, false));
        assert_eq!(Turn::Idle.gave_up(), (Turn::Idle, Step::Nothing));
    }

    #[test]
    fn a_menu_presented_again_that_never_opens_ends_the_hold() {
        let (t, _) = Turn::Idle.opening(true, true);
        let (t, _) = t.again();
        assert_eq!(t.gave_up(), (Turn::Idle, Step::Release));
    }

    #[test]
    fn a_focused_window_ends_any_hold_and_unsticks_the_turn() {
        for stuck in [Turn::Held, Turn::Again, Turn::Shown] {
            assert_eq!(stuck.window_focused(), (Turn::Idle, Step::Release), "{stuck:?}");
        }
        assert_eq!(Turn::Idle.window_focused(), (Turn::Idle, Step::Nothing));
        // A timer that fires after the window ended the hold clicks nothing.
        let (t, _) = Turn::Idle.opening(true, true);
        let (t, _) = t.window_focused();
        assert_eq!(t.again(), (Turn::Idle, false));
        // And the next opening away is held again.
        assert_eq!(t.opening(true, true), (Turn::Held, Step::Hold));
    }

    #[test]
    fn the_watchdog_and_a_late_timer_do_nothing_once_the_menu_was_seen() {
        let (t, _) = Turn::Idle.opening(true, true);
        let (t, _) = t.again();
        let (t, _) = t.opening(false, true);
        assert_eq!(t, Turn::Shown);
        // A watchdog firing while the menu is open must not end the hold early.
        assert_eq!(t.gave_up(), (Turn::Shown, Step::Nothing));
        // A second `again:` (e.g. a stale timer) must not click a second time.
        assert_eq!(t.again(), (Turn::Shown, false));
        let (t, _) = t.closed();
        assert_eq!(t.gave_up(), (Turn::Idle, Step::Nothing));
    }
}
