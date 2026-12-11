//! 焦点在内嵌网页里时，不带 ⌘、⌃ 的按键只归网页，GPUI 的视图不碰。
//!
//! gpui-webview 没向 GPUI 的键盘路由登记网页视图，所以 GPUI 不知道键盘在网页手里，
//! 照样接下方向键，喂给自己的输入法上下文；微信输入法随即回吐一个控制字符
//! （左右上下是 U+001C～U+001F），落进网页输入框显示成方块，光标也不动。
//! GPUI 没有关掉这一步的接口，这里在运行时包住它视图类的两个按键入口。

use std::sync::OnceLock;

use objc2::runtime::{AnyClass, Bool, Imp, NSObjectProtocol, Sel};
use objc2::sel;
use objc2_app_kit::{NSEvent, NSEventModifierFlags, NSView};

type KeyEquivalent = extern "C-unwind" fn(&NSView, Sel, &NSEvent) -> Bool;
type KeyDown = extern "C-unwind" fn(&NSView, Sel, &NSEvent);

static KEY_EQUIVALENT: OnceLock<Imp> = OnceLock::new();
static KEY_DOWN: OnceLock<Imp> = OnceLock::new();

/// 在 GPUI 启动后调用一次。
pub fn install() {
    let Some(class) = AnyClass::get(c"GPUIView") else {
        eprintln!("u-brain-native: 找不到 GPUIView，网页里的方向键可能打出方块");
        return;
    };
    // SAFETY: 两个替换函数的签名和各自选择器一致；原实现先存好再替换，主线程上只做一次。
    unsafe {
        replace(class, sel!(performKeyEquivalent:), &KEY_EQUIVALENT, std::mem::transmute::<KeyEquivalent, Imp>(key_equivalent));
        replace(class, sel!(keyDown:), &KEY_DOWN, std::mem::transmute::<KeyDown, Imp>(key_down));
    }
}

/// # Safety
///
/// `imp` 的签名必须和 `selector` 一致。
unsafe fn replace(class: &AnyClass, selector: Sel, original: &OnceLock<Imp>, imp: Imp) {
    let Some(method) = class.instance_method(selector) else {
        eprintln!("u-brain-native: GPUIView 没有 {selector:?}，网页里的方向键可能打出方块");
        return;
    };
    if original.set(method.implementation()).is_ok() {
        // SAFETY: 由调用方保证签名一致。
        unsafe { method.set_implementation(imp) };
    }
}

/// 这个按键是否该只交给网页：键盘在某个网页视图手里，而且不是应用快捷键。
fn belongs_to_page(view: &NSView, event: &NSEvent) -> bool {
    if event.modifierFlags().intersects(NSEventModifierFlags::Command | NSEventModifierFlags::Control) {
        return false;
    }
    let Some(web_view) = AnyClass::get(c"WKWebView") else { return false };
    view.window().and_then(|window| window.firstResponder()).is_some_and(|responder| responder.isKindOfClass(web_view))
}

extern "C-unwind" fn key_equivalent(view: &NSView, selector: Sel, event: &NSEvent) -> Bool {
    if belongs_to_page(view, event) {
        // 回答「不是我的快捷键」，AppKit 接着按普通按键发给网页。
        return Bool::NO;
    }
    let Some(original) = KEY_EQUIVALENT.get() else { return Bool::NO };
    // SAFETY: 存下来的就是这个选择器原来的实现。
    let original = unsafe { std::mem::transmute::<Imp, KeyEquivalent>(*original) };
    original(view, selector, event)
}

extern "C-unwind" fn key_down(view: &NSView, selector: Sel, event: &NSEvent) {
    // 网页没用掉的按键会沿响应链回到这里（比如光标已在末尾时按右键），同样不能让输入法再处理。
    if belongs_to_page(view, event) {
        return;
    }
    let Some(original) = KEY_DOWN.get() else { return };
    // SAFETY: 存下来的就是这个选择器原来的实现。
    let original = unsafe { std::mem::transmute::<Imp, KeyDown>(*original) };
    original(view, selector, event)
}
