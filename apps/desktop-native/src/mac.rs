//! GPUI 没有的几个 AppKit 窗口操作：收起窗口但不关、置顶但不抢焦点、按屏幕坐标摆放、
//! 去掉窗框（托盘面板和提醒弹框由网页自己画卡片，同 Tauri 壳的 `decorations(false)`），
//! 以及托盘标题字号。全部只在主线程调用。

use gpui_kit::Window;
use objc2::{AllocAnyThread, MainThreadMarker, runtime::AnyObject};
use objc2::rc::Retained;
use objc2_app_kit::{NSBaselineOffsetAttributeName, NSFontAttributeName, NSFontWeightSemibold, NSMutableParagraphStyle, NSParagraphStyleAttributeName};
use objc2_app_kit::{NSEvent, NSFont, NSScreen, NSStatusItem, NSView, NSWindow, NSWindowButton, NSWindowStyleMask};
use objc2_foundation::{NSAttributedString, NSDictionary, NSNumber, NSString};
use wry::raw_window_handle::{HasWindowHandle, RawWindowHandle};
use you_brain_desktop_core::geometry::{PxPoint, PxRect};

fn ns_window(window: &Window) -> Option<Retained<NSWindow>> {
    let handle = HasWindowHandle::window_handle(window).ok()?;
    let RawWindowHandle::AppKit(handle) = handle.as_raw() else { return None };
    // SAFETY: GPUI 给的 AppKit 句柄指向窗口里活着的 NSView，在主线程上用。
    let view = unsafe { handle.ns_view.cast::<NSView>().as_ref() };
    view.window()
}

/// 收起窗口：不关，网页和状态都留着，下次直接摆出来。
pub fn hide(window: &Window) {
    if let Some(ns) = ns_window(window) {
        ns.orderOut(None);
    }
}

pub fn is_visible(window: &Window) -> bool {
    ns_window(window).is_some_and(|ns| ns.isVisible())
}

pub fn set_floating(window: &Window, floating: bool) {
    if let Some(ns) = ns_window(window) {
        ns.setLevel(if floating { objc2_app_kit::NSFloatingWindowLevel } else { objc2_app_kit::NSNormalWindowLevel });
    }
}

/// 摆到最前面但不激活 U-Brain：用户正在用的应用保持焦点（同 Tauri 壳 `present_without_focus`）。
pub fn present_without_focus(window: &Window) {
    if let Some(ns) = ns_window(window) {
        ns.orderFrontRegardless();
    }
}

/// 内容层按玻璃圆角裁剪，外投影交给窗口绘制。保留面板的非激活行为。
pub fn make_borderless(window: &Window, radius: f64) {
    let Some(ns) = ns_window(window) else { return };
    let keep = ns.styleMask() & NSWindowStyleMask::NonactivatingPanel;
    ns.setStyleMask(NSWindowStyleMask::Borderless | NSWindowStyleMask::FullSizeContentView | keep);
    for button in [NSWindowButton::CloseButton, NSWindowButton::MiniaturizeButton, NSWindowButton::ZoomButton] {
        if let Some(button) = ns.standardWindowButton(button) {
            button.setHidden(true);
        }
    }
    ns.setHasShadow(true);
    if let Some(view) = ns.contentView() {
        round_view(&view, radius);
    }
}

/// 主屏高度：AppKit 的屏幕坐标以主屏左下角为原点、y 向上；这里统一换成左上角原点、y 向下。
fn primary_height(mtm: MainThreadMarker) -> f64 {
    NSScreen::screens(mtm).iter().next().map_or(0.0, |screen| screen.frame().size.height)
}

/// 把窗口左上角放到 `origin`（全局逻辑坐标，左上角原点，y 向下）。
pub fn move_to(window: &Window, origin: PxPoint) {
    let (Some(ns), Some(mtm)) = (ns_window(window), MainThreadMarker::new()) else { return };
    let mut frame = ns.frame();
    frame.origin.x = origin.x;
    frame.origin.y = primary_height(mtm) - origin.y - frame.size.height;
    ns.setFrame_display(frame, true);
}

/// 鼠标所在屏幕的可用区域（去掉菜单栏和 Dock）；找不到就用主屏。坐标同 `move_to`。
pub fn work_area_at_pointer() -> Option<PxRect> {
    let mtm = MainThreadMarker::new()?;
    let pointer = NSEvent::mouseLocation();
    let screens = NSScreen::screens(mtm);
    let contains = |screen: &NSScreen| {
        let frame = screen.frame();
        pointer.x >= frame.origin.x
            && pointer.x < frame.origin.x + frame.size.width
            && pointer.y >= frame.origin.y
            && pointer.y < frame.origin.y + frame.size.height
    };
    let screen = screens.iter().find(|screen| contains(screen)).or_else(|| screens.iter().next())?;
    let visible = screen.visibleFrame();
    let top = primary_height(mtm) - visible.origin.y - visible.size.height;
    Some(PxRect { x: visible.origin.x, y: top, width: visible.size.width, height: visible.size.height })
}

/// 菜单栏图标在屏幕上的位置和它所在屏幕的可用区域。坐标同 `move_to`。
pub fn status_item_frame(item: &NSStatusItem) -> Option<(PxRect, PxRect)> {
    let mtm = MainThreadMarker::new()?;
    let button = item.button(mtm)?;
    let window = button.window()?;
    let frame = window.frame();
    let height = primary_height(mtm);
    let icon = PxRect { x: frame.origin.x, y: height - frame.origin.y - frame.size.height, width: frame.size.width, height: frame.size.height };
    let screen = window.screen()?;
    let visible = screen.visibleFrame();
    let area = PxRect { x: visible.origin.x, y: height - visible.origin.y - visible.size.height, width: visible.size.width, height: visible.size.height };
    Some((icon, area))
}

/// NSStatusBarButton 默认按单行基线摆放，双行需要下移以免裁掉第一行。
pub fn set_status_title(item: &NSStatusItem, title: &str) {
    let Some(mtm) = MainThreadMarker::new() else { return };
    let Some(button) = item.button(mtm) else { return };
    let style = NSMutableParagraphStyle::new();
    style.setMinimumLineHeight(10.);
    style.setMaximumLineHeight(10.);
    let offset = NSNumber::new_f64(-4.5);
    // SAFETY: AppKit 的三个属性分别接受 NSFont、NSParagraphStyle 和 NSNumber。
    let label = unsafe {
        let font = NSFont::monospacedSystemFontOfSize_weight(8.5, NSFontWeightSemibold);
        let attrs = NSDictionary::<NSString, AnyObject>::from_slices(
            &[NSFontAttributeName, NSParagraphStyleAttributeName, NSBaselineOffsetAttributeName],
            &[&font, &style, &offset],
        );
        NSAttributedString::initWithString_attributes(NSAttributedString::alloc(), &NSString::from_str(title), Some(&attrs))
    };
    button.setUsesSingleLineMode(false);
    button.setAttributedTitle(&label);
}

/// 指针在窗口内容里的位置（左上角原点）。鼠标移到内嵌网页上时 GPUI 收不到事件，只能问 AppKit。
pub fn pointer_in_window(window: &Window) -> Option<(f32, f32)> {
    let point = ns_window(window)?.mouseLocationOutsideOfEventStream();
    Some((point.x as f32, f32::from(window.viewport_size().height) - point.y as f32))
}

/// 给内嵌网页切圆角：网页是盖在 GPUI 上面的原生视图，GPUI 的圆角边框裁不到它，四个直角会压住边线。
pub fn round_webview(webview: &wry::WebView, radius: f64) {
    use wry::WebViewExtMacOS;
    let view = webview.webview();
    round_view(&view, radius);
}

fn round_view(view: &NSView, radius: f64) {
    view.setWantsLayer(true);
    // SAFETY: 主线程上的 NSView，wantsLayer 之后检查 CALayer 是否存在。
    unsafe {
        let layer: *mut objc2::runtime::AnyObject = objc2::msg_send![view, layer];
        if let Some(layer) = layer.as_ref() {
            let _: () = objc2::msg_send![layer, setCornerRadius: radius];
            let _: () = objc2::msg_send![layer, setMasksToBounds: true];
        }
    }
}
