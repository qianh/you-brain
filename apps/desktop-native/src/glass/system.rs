//! macOS 26 的玻璃只能折射同一窗口下方的内容。把可选底图和系统玻璃放在
//! GPUI 下方，GPUI 继续绘制文字和控件、处理命中测试。只在主线程操作。
use super::{Landscape, ambient, liquid};
use crate::theme::{Palette, Resolved};
use gpui_kit::{App, Bounds, ElementId, EntityId, Global, ObjectFit, Pixels, RenderImage, Window, WindowId};
use objc2::{AllocAnyThread, MainThreadMarker, rc::Retained, runtime::AnyClass};
use objc2_app_kit::{
    NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua, NSAppearanceNameDarkAqua, NSBitmapImageRep, NSColor,
    NSDeviceRGBColorSpace, NSGlassEffectView, NSGlassEffectViewStyle, NSImage, NSImageScaling, NSImageView, NSShadow,
    NSView, NSWindowOrderingMode,
};
use std::{cell::RefCell, collections::HashMap};
use wry::raw_window_handle::{HasWindowHandle, RawWindowHandle};

#[derive(Default)]
struct Scenes(RefCell<HashMap<WindowId, Scene>>);
impl Global for Scenes {}

struct Scene {
    root: Retained<NSView>,
    photo: Retained<NSImageView>,
    dark: bool,
    image_id: Option<usize>,
    theme: Resolved,
    slots: HashMap<EntityId, usize>,
    last_clip: Option<Retained<NSView>>,
}

struct Pane {
    root: Retained<NSView>,
    clip: Retained<NSView>,
    glass: Retained<NSGlassEffectView>,
}

impl Drop for Pane {
    fn drop(&mut self) {
        self.clip.removeFromSuperview();
    }
}

impl Drop for Scene {
    fn drop(&mut self) {
        self.root.removeFromSuperview();
    }
}

fn bitmap(source: &RenderImage) -> Option<Retained<NSImage>> {
    let size = source.size(0);
    let (w, h) = (size.width.0 as isize, size.height.0 as isize);
    let bytes = source.as_bytes(0)?;
    if bytes.len() != (w * h * 4) as usize {
        return None;
    }
    // SAFETY: 传空 planes 让 AppKit 分配可写存储，每个像素四个字节。
    let rep = unsafe {
        NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel(
            NSBitmapImageRep::alloc(), std::ptr::null_mut(), w, h, 8, 4, true, false,
            NSDeviceRGBColorSpace, w * 4, 32,
        )?
    };
    let dest = rep.bitmapData();
    if dest.is_null() {
        return None;
    }
    // SAFETY: 独立的 AppKit 缓冲区恰为 h 行，每行 w * 4 字节。没有借用原始纹理。
    let pixels = unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), dest, bytes.len());
        std::slice::from_raw_parts_mut(dest, bytes.len())
    };
    // NSBitmapImageRep 的 8 位交错通道按 RGBA 排列，GPUI 使用 BGRA。
    for pixel in pixels.chunks_exact_mut(4) {
        pixel.swap(0, 2);
    }
    let image = NSImage::new();
    image.addRepresentation(&rep);
    Some(image)
}

// AppKit 的位图使用预乘透明度。小尺寸连续色带放在玻璃下，透出窗口的系统模糊。
fn ambient_image(p: Palette) -> Option<Retained<NSImage>> {
    let (top, base) = ambient(p);
    let pixels = image::RgbaImage::from_fn(96, 96, |x, y| {
        let (x, y) = (x as f32 / 95., y as f32 / 95.);
        let t = (0.6 * x + 0.95 * y).min(1.);
        let mix = |a: f32, b: f32| a + (b - a) * t;
        let alpha = (mix(top.a, base.a) * 255.).round() as u8;
        let channel = |a, b| (mix(a, b).clamp(0., 1.) * f32::from(alpha)).round() as u8;
        image::Rgba([channel(top.b, base.b), channel(top.g, base.g), channel(top.r, base.r), alpha])
    });
    bitmap(&RenderImage::new([image::Frame::new(pixels)]))
}

impl Scene {
    fn new(window: &Window, source: Option<&RenderImage>, p: Palette) -> Option<Self> {
        let dark = p.theme.is_dark();
        let mtm = MainThreadMarker::new()?;
        let RawWindowHandle::AppKit(handle) = HasWindowHandle::window_handle(window).ok()?.as_raw() else {
            return None;
        };
        // SAFETY: 主线程上借用当前窗口仍然存活的 GPUI NSView。
        let gpui = unsafe { handle.ns_view.cast::<NSView>().as_ref() };
        // SAFETY: 只用 GPUI 视图的直属父容器挂载背景，不修改现有子视图。
        let parent = unsafe { gpui.superview() }?;
        let root = NSView::new(mtm);
        root.setWantsLayer(true);
        root.setClipsToBounds(true);
        // SAFETY: 两个系统常量在支持系统玻璃的 macOS 上均可用。
        let name = unsafe {
            if dark {
                NSAppearanceNameDarkAqua
            } else {
                NSAppearanceNameAqua
            }
        };
        root.setAppearance(NSAppearance::appearanceNamed(name).as_deref());
        let photo = NSImageView::new(mtm);
        let image = match source {
            Some(source) => bitmap(source)?,
            None => ambient_image(p)?,
        };
        photo.setImage(Some(&image));
        photo.setImageScaling(NSImageScaling::ScaleAxesIndependently);
        root.addSubview(&photo);
        parent.addSubview_positioned_relativeTo(&root, NSWindowOrderingMode::Below, Some(gpui));
        Some(Self {
            root,
            photo,
            dark,
            theme: p.theme,
            image_id: source.map(|image| image.id.0),
            slots: HashMap::new(),
            last_clip: None,
        })
    }
}

// AppKit 坐标从左下角开始，保留 GPUI 的亚像素位置。
fn local_origin(b: Bounds<Pixels>, parent: Bounds<Pixels>) -> (f64, f64) {
    (
        f64::from(f32::from(b.left() - parent.left())),
        f64::from(f32::from(parent.bottom() - b.bottom())),
    )
}

fn frame(view: &NSView, b: Bounds<Pixels>, parent: Bounds<Pixels>) {
    let mut rect = view.frame();
    (rect.origin.x, rect.origin.y) = local_origin(b, parent);
    rect.size.width = f64::from(f32::from(b.size.width));
    rect.size.height = f64::from(f32::from(b.size.height));
    if view.frame() != rect {
        view.setFrame(rect);
    }
}

pub(super) fn available(p: Palette) -> bool {
    liquid(p) && AnyClass::get(c"NSGlassEffectView").is_some()
}

pub(super) fn begin(p: Palette, scene: Option<&Landscape>, window: &Window, cx: &mut App) -> bool {
    let key = window.window_handle().window_id();
    if !cx.has_global::<Scenes>() {
        cx.set_global(Scenes::default());
        cx.on_window_closed(|cx, id| {
            cx.global::<Scenes>().0.borrow_mut().remove(&id);
        })
        .detach();
    }
    let mut scenes = cx.global::<Scenes>().0.borrow_mut();
    if !available(p) {
        scenes.remove(&key);
        return false;
    }
    let source = scene.map(|scene| scene.clear.as_ref());
    let image_id = source.map(|image| image.id.0);
    if scenes.get(&key).is_none_or(|s| s.theme != p.theme || s.image_id != image_id) {
        scenes.remove(&key);
        let Some(next) = Scene::new(window, source, p) else {
            return false;
        };
        scenes.insert(key, next);
    }
    let current = scenes.get_mut(&key).unwrap();
    let viewport = Bounds::new(Default::default(), window.viewport_size());
    frame(&current.root, viewport, viewport);
    if let Some(source) = source {
        frame(&current.photo, ObjectFit::Cover.get_bounds(viewport, source.size(0)), viewport);
    } else {
        frame(&current.photo, viewport, viewport);
    }
    current.slots.clear();
    current.last_clip = None;
    true
}

// overflow_hidden 会把内容裁剪到面板本身。只在完整可见的边为投影留白，
// 否则圆角外会出现方形切口。实际滚出视口的边仍严格按滚动区裁剪。
fn shadow_clip(bounds: Bounds<Pixels>, mask: Bounds<Pixels>) -> Option<Bounds<Pixels>> {
    let visible = bounds.intersect(&mask);
    if visible.is_empty() {
        return None;
    }
    let pad = gpui_kit::px(24.);
    Some(visible.extend(gpui_kit::Edges {
        left: if mask.left() <= bounds.left() {
            pad
        } else {
            Default::default()
        },
        top: if mask.top() <= bounds.top() {
            pad
        } else {
            Default::default()
        },
        right: if mask.right() >= bounds.right() {
            pad
        } else {
            Default::default()
        },
        bottom: if mask.bottom() >= bounds.bottom() {
            pad
        } else {
            Default::default()
        },
    }))
}

impl Pane {
    fn new(scene: &Scene) -> Self {
        let mtm = MainThreadMarker::new().unwrap();
        let clip = NSView::new(mtm);
        clip.setClipsToBounds(true);
        let glass = NSGlassEffectView::new(mtm);
        glass.setStyle(NSGlassEffectViewStyle::Regular);
        // 让投影跟随系统玻璃的实际轮廓，避免在透光区再叠一层深色。
        let shadow = NSShadow::new();
        let mut offset = shadow.shadowOffset();
        offset.width = 0.;
        offset.height = -3.;
        shadow.setShadowOffset(offset);
        shadow.setShadowBlurRadius(10.);
        let color = if scene.dark {
            NSColor::colorWithSRGBRed_green_blue_alpha(0.01, 0.02, 0.06, 0.32)
        } else {
            NSColor::colorWithSRGBRed_green_blue_alpha(0.08, 0.18, 0.32, 0.21)
        };
        shadow.setShadowColor(Some(&color));
        glass.setWantsLayer(true);
        glass.setShadow(Some(&shadow));
        clip.addSubview(&glass);
        // 滚回视口的卡片插在上一块之后，避免其阴影盖住已有的后续卡片。
        let previous = scene.last_clip.as_deref().unwrap_or(&scene.photo);
        scene.root.addSubview_positioned_relativeTo(&clip, NSWindowOrderingMode::Above, Some(previous));
        Self { root: scene.root.clone(), clip, glass }
    }
}

pub(super) fn place(bounds: Bounds<Pixels>, corner: f32, window: &mut Window, cx: &App) -> bool {
    let Some(all) = cx.try_global::<Scenes>() else {
        return false;
    };
    let mut scenes = all.0.borrow_mut();
    let Some(scene) = scenes.get_mut(&Window::window_handle(window).window_id()) else {
        return false;
    };
    // 同一视图内可能有多块无 id 的卡片。按视图分别编号，兄弟视图被复用时不影响序号。
    let slot = scene.slots.entry(window.current_view()).or_default();
    let id = ElementId::named_usize("native-glass", *slot);
    *slot += 1;
    let Some(clip_bounds) = shadow_clip(bounds, window.content_mask().bounds) else {
        return true;
    };
    // 侧栏重绘时 GPUI 会跳过已缓存内容的 prepaint，但仍保留其元素状态。
    // 由 GPUI 管理玻璃的生命周期，只有面板真正离开画面时才移除对应的 NSView。
    window.with_global_id(id, |id, window| {
        window.with_element_state(id, |pane: Option<Pane>, window| {
            let pane = pane
                .filter(|pane| std::ptr::eq(&*pane.root, &*scene.root))
                .unwrap_or_else(|| Pane::new(scene));
            if pane.glass.cornerRadius() != f64::from(corner) {
                pane.glass.setCornerRadius(f64::from(corner));
            }
            let viewport = Bounds::new(Default::default(), window.viewport_size());
            frame(&pane.clip, clip_bounds, viewport);
            frame(&pane.glass, bounds, clip_bounds);
            scene.last_clip = Some(pane.clip.clone());
            (true, pane)
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui_kit::{point, px, size};

    #[test]
    fn scrolling_clips_the_lens_without_moving_its_corners() {
        let viewport = Bounds::new(point(px(0.), px(0.)), size(px(500.), px(300.)));
        let clip = Bounds::new(point(px(10.), px(70.)), size(px(450.), px(220.)));
        let pane = Bounds::new(point(px(5.5), px(55.)), size(px(410.), px(250.)));
        let visible = clip.intersect(&pane);
        let padded = shadow_clip(pane, clip).unwrap();
        assert_eq!(padded.left(), clip.left());
        assert_eq!(padded.top(), clip.top());
        assert_eq!(padded.bottom(), clip.bottom());
        assert!(padded.right() > pane.right());
        assert_eq!(shadow_clip(pane, pane), Some(pane.dilate(px(24.))));
        assert_eq!(local_origin(visible, viewport), (10., 10.));
        assert_eq!(local_origin(pane, visible), (-4.5, -15.));
        assert_eq!(local_origin(pane, viewport), (5.5, -5.));
    }
}
