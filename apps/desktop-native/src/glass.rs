//! 背景、内容、悬浮导航分层绘制。只让导航折射背景，保持正文和内嵌页面清晰。
use std::sync::Arc;

#[cfg(target_os = "macos")]
mod system;

pub mod wallpaper;
use wallpaper::{Mode, Wallpaper};

use gpui_kit::prelude::*;
use gpui_kit::*;

use crate::theme::{GlassMode, Palette};

pub fn liquid(p: Palette) -> bool {
    p.glass == GlassMode::Liquid && enabled()
}

/// 玻璃会透出亮度不同的底景。辅助字沿用主题色相，向正文色靠拢。
pub fn palette(theme: crate::theme::Resolved, glass: GlassMode, transparency: bool) -> Palette {
    let mut p = Palette { glass, ..crate::theme::palette(theme) };
    if glass == GlassMode::Liquid && transparency {
        let ink = rgba(p.text);
        p.text_2 = rgba(p.text_2).blend(ink.alpha(0.28)).into();
        p.text_3 = rgba(p.text_3).blend(ink.alpha(0.35)).into();
    }
    p
}

#[cfg(target_os = "macos")]
pub fn enabled() -> bool {
    !objc2_app_kit::NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceTransparency()
}

#[cfg(not(target_os = "macos"))]
pub fn enabled() -> bool {
    true
}

#[derive(Clone)]
struct Landscape {
    clear: Arc<RenderImage>,
    frost: Arc<RenderImage>,
    reflection: Arc<RenderImage>,
}

// 透射光曲线。原图是日出前的暗景，先提亮中间调再覆薄色，避免靠叠白填平明暗。
fn daylight(ambient: f32) -> [u8; 256] {
    std::array::from_fn(|i| {
        let inverse = 1. - i as f32 / 255.;
        (255. * (1. - (1. - ambient) * inverse.powf(1.65))).round() as u8
    })
}

// 模拟玻璃表面映出的窗光。只缓存平滑的光强分布，轮廓和折射仍按屏幕像素画。
fn reflection(u: f32, v: f32) -> f32 {
    let beam = u + 0.29 * v;
    let key = (1. - beam / 0.72).max(0.).powi(2);
    let glint = (-((beam - 0.38) / 0.12).powi(2)).exp();
    let bounce = ((beam - 0.84) / 0.45).clamp(0., 1.).powi(2);
    0.52 * key + 0.32 * glint * (1. - v) + 0.40 * bounce + 0.16 * (1. - v).powi(6)
}

impl Landscape {
    fn from_photo(mut photo: image::RgbaImage, dark: bool) -> Self {
        if !dark {
            let [red, green, blue] = [0.34, 0.45, 0.55].map(daylight);
            for pixel in photo.pixels_mut() {
                pixel[0] = red[pixel[0] as usize];
                pixel[1] = green[pixel[1] as usize];
                pixel[2] = blue[pixel[2] as usize];
            }
        }
        // 深色主题下限制照片高光，白色壁纸上也要能读清浅色文字。
        // GPUI 按 BGRA 上传，散射与清晰底景共享颜色和尺寸。
        for pixel in photo.pixels_mut() {
            if dark {
                let peak = pixel[0].max(pixel[1]).max(pixel[2]);
                if peak > 119 {
                    let scale = (119. + f32::from(peak - 119) * 0.24) / f32::from(peak);
                    for channel in &mut pixel.0[..3] {
                        *channel = (f32::from(*channel) * scale).round() as u8;
                    }
                }
            }
            pixel.0.swap(0, 2);
        }
        // 磨砂半径按底图长边缩放，避免大图几乎看不出散射。
        let sigma = (photo.width().max(photo.height()) as f32 / 120.).max(1.5);
        let frost = image::imageops::fast_blur(&photo, sigma);
        let sheen = image::RgbaImage::from_fn(256, 128, |x, y| {
            let intensity = reflection(x as f32 / 255., y as f32 / 127.);
            let strength = if dark { 0.16 } else { 1. };
            image::Rgba([255, 253, 243, (255. * strength * intensity) as u8])
        });
        let texture = |pixels| Arc::new(RenderImage::new([image::Frame::new(pixels)]));
        Self { clear: texture(photo), frost: texture(frost), reflection: texture(sheen) }
    }
}

// 同一次解码生成昼夜两套颜色，切换主题时底景和折射同步更新，不出现空白帧。
struct Landscapes {
    day: Landscape,
    night: Landscape,
}

impl Landscapes {
    fn decode() -> Option<Arc<Self>> {
        let photo = image::load_from_memory(include_bytes!("../../web/src/assets/winter-dawn.webp")).ok()?.into_rgba8();
        Some(Self::from_photo(photo))
    }

    fn from_photo(photo: image::RgbaImage) -> Arc<Self> {
        Arc::new(Self {
            day: Landscape::from_photo(photo.clone(), false),
            night: Landscape::from_photo(photo, true),
        })
    }

    fn current(p: Palette, window: &mut Window, cx: &mut App) -> Option<Landscape> {
        let state = cx.global::<Wallpaper>();
        let scenes = match state.mode {
            Mode::Default => window.use_asset::<Self>(&(), cx)??,
            Mode::Custom => state.custom.clone()?,
            Mode::Off => return None,
        };
        Some(if p.theme.is_dark() { scenes.night.clone() } else { scenes.day.clone() })
    }
}

impl Asset for Landscapes {
    type Source = ();
    type Output = Option<Arc<Self>>;

    fn load(_: (), _: &mut App) -> impl Future<Output = Self::Output> + Send + 'static {
        async { Self::decode() }
    }
}

fn wash(start: Rgba, end: Rgba) -> Background {
    linear_gradient(155.0, linear_color_stop(start, 0.0), linear_color_stop(end, 1.0))
}

fn scene_tint(p: Palette) -> Background {
    let dark = p.theme.is_dark();
    let (sky, lake) = if p.theme.light_rail() || dark { p.rail_gradient() } else { (p.surface, p.surface_2) };
    let mut hue = Hsla::from(rgba(p.accent));
    hue.l = if dark { 0.15 } else { 0.84 };
    hue.s = hue.s.min(0.62);
    let bottom = rgba(lake).blend(Rgba::from(hue).alpha(0.68));
    let (top, base) = match (dark, liquid(p)) {
        (true, true) => (0.43, 0.32),
        (true, false) => (0.37, 0.12),
        (false, true) => (0.45, 0.08),
        (false, false) => (0.56, 0.15),
    };
    wash(rgba(sky).alpha(top), bottom.alpha(base))
}

// 无照片时用同一套主题渐变，材质只控制窗口是否模糊背后的内容。
fn ambient(p: Palette) -> (Rgba, Rgba) {
    let canvas = rgba(p.canvas());
    let (sky, lake) = if p.theme.light_rail() || p.theme.is_dark() {
        p.rail_gradient()
    } else {
        (p.surface_2, p.surface)
    };
    // 让背后窗口的明暗略微透入，又不让其文字干扰页头和分组名。
    let top = rgba(sky).blend(rgba(p.accent).alpha(0.06));
    (top.alpha(0.95), rgba(lake).blend(canvas.alpha(0.55)).alpha(0.96))
}

pub fn backdrop(p: Palette, window: &mut Window, cx: &mut App) -> Div {
    let layer = div().absolute().inset_0().overflow_hidden();
    let scene = enabled().then(|| Landscapes::current(p, window, cx)).flatten();
    #[cfg(target_os = "macos")]
    let native = system::begin(p, scene.as_ref(), window, cx);
    #[cfg(not(target_os = "macos"))]
    let native = false;
    if !enabled() {
        return layer.bg(rgba(p.canvas()));
    }
    if native {
        // 无图时主题底色已经位于系统玻璃下方，不能在这里再盖住折射和高光。
        return if scene.is_some() { layer.bg(scene_tint(p)) } else { layer };
    }
    if scene.is_none() {
        let (top, base) = ambient(p);
        return layer.bg(wash(top, base));
    }
    layer
        .bg(rgba(p.canvas()).alpha(0.78))
        .children(scene.map(|scene| img(scene.clear).absolute().size_full().object_fit(ObjectFit::Cover).opacity(0.93)))
        .child(div().absolute().inset_0().bg(scene_tint(p)))
}

// 悬停展开时，侧栏覆盖在正文和 WebView 上方。按窗口坐标补回被遮住的底景，
// 让壁纸保持原位，同时隔开两层文字。裁剪由侧栏的 overflow_hidden 负责。
pub fn rail_backdrop(p: Palette) -> impl IntoElement {
    canvas(
        move |_, window, cx| Landscapes::current(p, window, cx),
        move |bounds, scene, window, _| {
            let viewport = Bounds::new(Point::default(), window.viewport_size());
            let (top, base) = ambient(p);
            let background = wash(top.alpha(1.), base.alpha(1.));
            #[cfg(target_os = "macos")]
            let background = if scene.is_none() && system::available(p) {
                // AppKit 的 ambient_image 按窗口比例插值。窄栏取中央一列，
                // 用不透明底色承接，避免整窗斜渐变在左边长时间停留在起始色。
                let x = f32::from(bounds.center().x) / f32::from(viewport.size.width).max(1.);
                let start = top.alpha(1.).blend(base.alpha(0.6 * x));
                linear_gradient(180., linear_color_stop(start, 0.), linear_color_stop(base.alpha(1.), 1.))
            } else {
                background
            };
            window.paint_quad(fill(viewport, background));
            if let Some(scene) = scene {
                let photo = ObjectFit::Cover.get_bounds(viewport, scene.clear.size(0));
                let _ = window.paint_image(viewport, photo, px(0.).into(), scene.clear, 0, false);
                window.paint_quad(fill(viewport, scene_tint(p)));
            }
        },
    ).absolute().inset_0()
}

// 原生卡片与内嵌网页共用同一个入口。液态模式直接透出清晰底景。
fn frost_layer(p: Palette, corner: Pixels) -> Option<impl IntoElement> {
    (p.glass == GlassMode::Frosted && enabled()).then(|| {
        canvas(
            move |_, window, cx| Landscapes::current(p, window, cx),
            move |bounds, scene, window, _| {
                let Some(scene) = scene else { return };
                let viewport = Bounds::new(Point::default(), window.viewport_size());
                let photo = ObjectFit::Cover.get_bounds(viewport, scene.frost.size(0));
                let _ = window.paint_image(bounds, photo, corner.into(), scene.frost, 0, false);
                window.paint_quad(fill(bounds, scene_tint(p)).corner_radii(corner));
            },
        )
        .absolute()
        .inset_0()
    })
}

pub fn web_frost(p: Palette) -> Option<impl IntoElement> {
    frost_layer(p, px(0.))
}

pub fn toolbar(p: Palette) -> Background {
    let sky = if p.theme.is_dark() { p.surface_3 } else { p.surface };
    if liquid(p) {
        return wash(rgba(sky).alpha(0.31), rgba(p.surface).alpha(0.09));
    }
    wash(rgba(sky).alpha(0.52), rgba(p.surface).alpha(0.29))
}

// 弹层下可能有其他文字。用较厚的乳白或烟色玻璃保证前后两层文字不重叠。
pub fn floating(p: Palette) -> Background {
    if !enabled() { return rgba(p.surface).into(); }
    let top = if p.theme.is_dark() { p.surface_3 } else { p.surface };
    if liquid(p) {
        return wash(rgba(top).alpha(0.94), rgba(p.surface).alpha(0.86));
    }
    wash(rgba(top).alpha(0.98), rgba(p.surface).alpha(0.91))
}

// 以玻璃中心为缩放原点，长边和短边分别控制偏折，避免长列表把地平线拉离原位。
fn refract(scene: Bounds<Pixels>, pane: Bounds<Pixels>, bend: f32) -> Bounds<Pixels> {
    if bend == 0. { return scene; }
    let center = pane.center();
    let axis = |span: Pixels| 1.0 + bend * 2.0 / f32::from(span).max(80.0);
    let x = axis(pane.size.width);
    let y = axis(pane.size.height);
    Bounds::new(
        point(center.x + (scene.origin.x - center.x) * x, center.y + (scene.origin.y - center.y) * y),
        size(scene.size.width * x, scene.size.height * y),
    )
}

fn radius(p: Palette) -> f32 {
    if liquid(p) { 22.0 } else { 18.0 }
}

/// 嵌在 [`panel`] 里的透明 WebView 圆角：扣掉 1px 描边，贴齐外层玻璃弧度。
pub fn webview_radius(p: Palette) -> f64 {
    f64::from((radius(p) - 1.0).max(0.0))
}

// (向内距离，折射偏移)，单位为逻辑像素。只有窄边折射，中央和窗口底景逐像素对齐。
const LIQUID: &[(f32, f32)] = &[(0., 19.), (0.5, 14.), (1.5, 9.), (2.5, 5.), (4., 2.5), (5.5, 1.), (7., 0.)];
const FROSTED: &[(f32, f32)] = &[(0., 8.), (1., 3.), (2., 1.), (3., 0.)];

// 镜面高光沿圆角相切并向两端收尖。上下两个角使用同一条曲线，避免等宽白框。
fn glint(bounds: Bounds<Pixels>, radius: Pixels, opposite: bool, dark: bool, window: &mut Window) {
    let r = f32::from(radius);
    let w = f32::from(bounds.size.width);
    let h = f32::from(bounds.size.height);
    if w < 2. * r || h < 2. * r { return; }
    let pt = |x: f32, y: f32| {
        if opposite { bounds.bottom_right() - point(px(x), px(y)) }
        else { bounds.origin + point(px(x), px(y)) }
    };
    let extent = (0.42 * w).clamp(r, 136.);
    let fall = (0.52 * h).clamp(r, 62.);
    let mut path = PathBuilder::fill();
    path.move_to(pt(0.6, fall));
    path.line_to(pt(0.6, r));
    // 四分之一圆的三次贝塞尔控制点。
    let k = 0.552285 * (r - 0.6);
    path.cubic_bezier_to(pt(r, 0.6), pt(0.6, r - k), pt(r - k, 0.6));
    path.line_to(pt(extent, 0.6));
    path.curve_to(pt(r, 2.1), pt((r * 1.4).min(extent), 1.9));
    path.cubic_bezier_to(pt(2., r), pt(r * 0.51, 2.1), pt(2., r * 0.51));
    path.curve_to(pt(0.6, fall), pt(1.6, (r * 1.2).min(fall)));
    path.close();
    if let Ok(path) = path.build() {
        let highlight = if opposite { 0xd5faffff } else { 0xffffffff };
        let distance = (window.mouse_position() - pt(r, r)).magnitude();
        let proximity = 1. - (distance as f32 / 160.).min(1.);
        let strength = if dark { 0.28 } else { 0.52 };
        window.paint_path(path, rgba(highlight).alpha(strength + proximity * 0.22));
    }
}

fn lens(bounds: Bounds<Pixels>, scene: Option<Landscape>, p: Palette, coat: Background, radius: Pixels, window: &mut Window) {
    if bounds.size.width <= px(7.) || bounds.size.height <= px(7.) {
        return;
    }
    let clear = liquid(p);

    if let Some(scene) = &scene {
        let viewport = Bounds::new(Point::default(), window.viewport_size());
        let photo = ObjectFit::Cover.get_bounds(viewport, scene.clear.size(0));
        let rim = if clear { LIQUID } else { FROSTED };
        // 极小面板等比收窄折射带，防止内层矩形反转。
        let scale = (f32::from(bounds.size.width.min(bounds.size.height)) / 44.).min(1.);
        for (index, &(inset, bend)) in rim.iter().enumerate() {
            let inset = px(inset * scale);
            let texture = if !clear && index == rim.len() - 1 { &scene.frost } else { &scene.clear };
            let _ = window.paint_image(
                bounds.inset(inset),
                refract(photo, bounds, bend * scale),
                (radius - inset).into(),
                texture.clone(),
                0,
                false,
            );
        }
    }
    let dark = p.theme.is_dark();
    let hairline = px(1.0 / window.scale_factor());
    let edge = rgba(0xffffff00).alpha(match (clear, dark) {
        (true, true) => 0.56,
        (true, false) => 0.88,
        (false, true) => 0.40,
        (false, false) => 0.78,
    });
    window.paint_quad(fill(bounds, coat).corner_radii(radius).border_widths(hairline).border_color(edge));
    if clear {
        if let Some(scene) = scene {
            let _ = window.paint_image(bounds, bounds, radius.into(), scene.reflection, 0, false);
        }
        // 上沿直射高光、下沿冷色反光，与清晰的中心分开画。
        window.paint_inset_shadows(
            bounds,
            radius.into(),
            &[
                BoxShadow {
                    color: rgba(if dark { 0xffffff94 } else { 0xfffffffa }).into(),
                    offset: point(px(1.), px(1.5)),
                    blur_radius: px(1.1),
                    spread_radius: px(0.),
                    inset: true,
                },
                BoxShadow {
                    color: rgba(if dark { 0xbdeaff78 } else { 0xbdeaffdd }).into(),
                    offset: point(-hairline, px(-1.5)),
                    blur_radius: px(1.5),
                    spread_radius: px(0.),
                    inset: true,
                },
                BoxShadow {
                    color: rgba(0x113c6d45).into(),
                    offset: point(px(-1.), px(-3.5)),
                    blur_radius: px(4.),
                    spread_radius: px(-1.5),
                    inset: true,
                },
            ],
        );
        glint(bounds, radius, false, dark, window);
        glint(bounds, radius, true, dark, window);
        return;
    }
    window.paint_inset_shadows(
        bounds,
        radius.into(),
        &[
            BoxShadow {
                color: rgba(0xffffff00).alpha(if dark { 0.32 } else { 0.88 }).into(),
                offset: point(hairline, px(1.5)),
                blur_radius: px(1.8),
                spread_radius: px(-0.5),
                inset: true,
            },
            BoxShadow {
                color: rgba(0x0817373b).into(),
                offset: point(px(-1.0), px(-2.0)),
                blur_radius: px(2.5),
                spread_radius: px(-1.0),
                inset: true,
            },
        ],
    );
}

/// 浮在工作区之上的导航和工具组。AppKit 负责实时折射、光照和阴影。
/// 无图时仍从窗口底层取色，只有悬浮控件接收局部反光。
pub fn navigation(p: Palette, corner: f32) -> Div {
    let group = div().relative().rounded(px(corner));
    if !enabled() {
        return group.bg(rgba(p.surface));
    }
    group.child(canvas(
        move |bounds, window, cx| {
            #[cfg(target_os = "macos")]
            if system::available(p) && system::place(bounds, corner, window, cx) {
                return None;
            }
            Some(Landscapes::current(p, window, cx))
        },
        move |bounds, fallback, window, _| {
            if let Some(scene) = fallback {
                let opacity = if liquid(p) { 0.42 } else { 0.68 };
                let coat = rgba(p.surface).alpha(opacity).into();
                lens(bounds, scene, p, coat, px(corner), window);
            } else {
                // 光滑底色缺少明暗交界。只在两个弧角收光，保留系统玻璃的透明中心。
                let r = px(corner).min(bounds.size.width.min(bounds.size.height) / 2.);
                let dark = p.theme.is_dark();
                let light = rgba(0xffffffff).alpha(if dark { 0.12 } else { 0.23 });
                window.paint_quad(fill(bounds, wash(light, light.alpha(0.01))).corner_radii(r));
                glint(bounds, r, false, dark, window);
                glint(bounds, r, true, dark, window);
            }
        },
    ).absolute().inset_0())
}

pub fn panel(p: Palette) -> Div {
    content(p, false)
}

pub fn liquid_rail(p: Palette) -> Div {
    // 与 deck/t3/inject.ts 的液态页面和侧栏叠色一致。
    let tint = rgba(if p.theme.is_dark() { 0x121827ff } else { 0xf7fbffff });
    let opacity = 1. - (1. - 0.25) * (1. - 0.23);
    panel(p).child(div().absolute().inset_0().rounded(px(radius(p))).bg(tint.alpha(opacity)))
}

pub fn reading_panel(p: Palette) -> Div {
    content(p, true)
}

// 正文仅在边缘收光。底图保持原位，长文用更厚的衬底隔开纹理。
fn content(p: Palette, reading: bool) -> Div {
    let corner = px(radius(p));
    let panel = div().relative().rounded(corner).border_1().border_color(rgba(p.border));
    if !enabled() {
        return panel.bg(rgba(p.surface));
    }
    let dark = p.theme.is_dark();
    let base = if dark { p.bg } else { p.surface };
    let clear = liquid(p);
    let coat = if clear {
        let (top, bottom) = match (dark, reading) {
            (true, false) => (0.42, 0.55),
            (true, true) => (0.68, 0.75),
            (false, false) => (0.65, 0.49),
            (false, true) => (0.80, 0.72),
        };
        wash(rgba(base).alpha(top), rgba(base).alpha(bottom))
    } else {
        rgba(base).alpha(if reading { 0.73 } else { 0.53 }).into()
    };
    let edge = if clear { 0.16 } else { 0.075 };
    panel.border_color(rgba(p.text).alpha(edge))
        .children(frost_layer(p, corner))
        .child(div().absolute().inset_0().rounded(corner).bg(coat).when(clear, |layer| {
            layer.border_t_1().border_color(rgba(0xffffffff).alpha(if dark { 0.13 } else { 0.74 }))
        }))
}

// 弹窗叠在已绘制的文字之上，不能用底图覆盖其背后的实际工作区。
pub fn dialog(p: Palette) -> Div {
    div().relative().rounded(px(radius(p))).border_1().border_color(rgba(p.border))
        .bg(floating(p)).shadow_lg()
}

pub fn paper(p: Palette) -> Background {
    if !enabled() { return rgba(p.surface).into(); }
    if p.theme.is_dark() {
        if liquid(p) { return rgba(p.surface).alpha(0.48).into(); }
        return rgba(p.text).alpha(0.12).into();
    }
    rgba(p.surface).alpha(if liquid(p) { 0.45 } else { 0.67 }).into()
}

#[cfg(test)]
mod tests {
    use super::{Bounds, Landscapes, point, px, refract, size};
    use crate::theme::{GlassMode, Resolved};
    use gpui_kit::{Rgba, rgba};

    #[test]
    fn liquid_pages_never_overlay_the_frosted_photo() {
        for theme in [Resolved::Dark, Resolved::Light] {
            let p = super::palette(theme, GlassMode::Liquid, true);
            assert!(super::frost_layer(p, px(22.)).is_none());
            assert!(super::web_frost(p).is_none());
        }
    }

    #[test]
    fn reduced_transparency_preserves_the_original_theme_ink() {
        for theme in [Resolved::Light, Resolved::Dark] {
            let original = crate::theme::palette(theme);
            for glass in [GlassMode::Frosted, GlassMode::Liquid] {
                let p = super::palette(theme, glass, false);
                assert_eq!((p.text_2, p.text_3), (original.text_2, original.text_3));
                assert_eq!(p.glass, glass);
            }
        }
    }

    #[test]
    fn small_text_stays_legible_over_the_brightest_and_darkest_desktops() {
        fn luminance(c: Rgba) -> f32 {
            let linear = |v: f32| {
                if v <= 0.04045 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }
            };
            0.2126 * linear(c.r) + 0.7152 * linear(c.g) + 0.0722 * linear(c.b)
        }
        for theme in [Resolved::Dark, Resolved::Light] {
            let p = super::palette(theme, GlassMode::Liquid, true);
            let (top, base) = super::ambient(p);
            for desktop in [rgba(0x000000ff), rgba(0xffffffff)] {
                for bg in [top, base] {
                    let background = luminance(desktop.blend(bg));
                    for color in [p.text, p.text_2, p.text_3] {
                        let ink = luminance(rgba(color));
                        let ratio = (ink.max(background) + 0.05) / (ink.min(background) + 0.05);
                        assert!(ratio >= 4.5, "{theme:?} {color:08x}: {ratio}");
                    }
                }
            }
        }
    }

    #[test]
    fn ambient_color_ignores_material_and_keeps_the_window_translucent() {
        for theme in [crate::theme::Resolved::Dark, crate::theme::Resolved::Light] {
            let mut p = crate::theme::palette(theme);
            p.glass = super::GlassMode::Frosted;
            let (a, b) = super::ambient(p);
            assert!(a.a < 1. && b.a < 1. && a.a > 0. && b.a > 0.);
            p.glass = super::GlassMode::Liquid;
            assert_eq!(super::ambient(p), (a, b));
        }
    }

    #[test]
    fn bright_wallpaper_keeps_shadow_detail_and_limits_dark_mode_highlights() {
        let photo = image::RgbaImage::from_fn(32, 32, |x, _| {
            if x < 16 { image::Rgba([15, 25, 35, 255]) } else { image::Rgba([255; 4]) }
        });
        let scenes = Landscapes::from_photo(photo);
        let dark = scenes.night.clear.as_bytes(0).unwrap();
        assert_eq!(&dark[..4], &[35, 25, 15, 255]);
        assert!(dark[124] < 160);
        assert_eq!(scenes.day.clear.as_bytes(0).unwrap()[124], 255);
        assert_ne!(scenes.night.frost.as_bytes(0).unwrap(), dark);
    }

    #[test]
    fn transmitted_light_keeps_tonal_order_and_glints_fade_in_the_center() {
        for ambient in [0.34, 0.45, 0.55] {
            let curve = super::daylight(ambient);
            assert!(curve.windows(2).all(|pair| pair[0] <= pair[1]));
            assert!(curve[128] > 128 && curve[128] < curve[255]);
            assert_eq!(curve[255], 255);
        }
        let center = super::reflection(0.5, 0.5);
        assert!(center < 0.05);
        assert!(super::reflection(0., 0.) > center && super::reflection(1., 1.) > center);
    }

    #[test]
    fn liquid_refraction_falls_off_toward_the_center() {
        let rim = super::LIQUID;
        assert!(rim.windows(2).all(|pair| pair[0].0 < pair[1].0 && pair[0].1 > pair[1].1));
        assert_eq!(rim.last().unwrap().1, 0.);
        assert_eq!(super::FROSTED.last().unwrap().1, 0.);
        assert!(rim[0].1 > super::FROSTED[0].1);
    }

    #[test]
    fn frosted_texture_preserves_the_full_landscape_resolution() {
        let scenes = Landscapes::decode().expect("原生玻璃底景");
        let size = scenes.day.clear.size(0);
        assert_eq!(size, scenes.day.frost.size(0));
        assert_eq!(size, scenes.night.clear.size(0));
        assert_eq!(size, scenes.night.frost.size(0));
    }

    #[test]
    fn refraction_keeps_the_center_and_covers_the_viewport() {
        let scene = Bounds::new(point(px(0.), px(0.)), size(px(1400.), px(900.)));
        let pane = Bounds::new(point(px(800.), px(60.)), size(px(260.), px(780.)));
        assert_eq!(refract(scene, pane, 0.), scene);
        let lens = refract(scene, pane, 12.);
        assert!(lens.left() <= scene.left() && lens.right() >= scene.right());
        assert!(lens.top() <= scene.top() && lens.bottom() >= scene.bottom());
        let x = |bounds: Bounds<_>| (pane.center().x - bounds.left()) / bounds.size.width;
        assert!((x(lens) - x(scene)).abs() < 0.0001);
    }
}
