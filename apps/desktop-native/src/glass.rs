//! 工作区共用两级山景纹理。玻璃只折射底景，文字、控件、内嵌页面始终画在玻璃上。
use std::sync::Arc;

#[cfg(target_os = "macos")]
mod system;

use gpui_kit::prelude::*;
use gpui_kit::*;

use crate::theme::{GlassMode, Palette};

pub fn liquid(p: Palette) -> bool {
    p.glass == GlassMode::Liquid && enabled()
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
        // GPUI 按 BGRA 上传，散射与清晰底景共享颜色和尺寸。
        for pixel in photo.pixels_mut() {
            pixel.0.swap(0, 2);
        }
        let frost = image::imageops::fast_blur(&photo, 1.55);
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
        Some(Arc::new(Self {
            day: Landscape::from_photo(photo.clone(), false),
            night: Landscape::from_photo(photo, true),
        }))
    }

    fn current(p: Palette, window: &mut Window, cx: &mut App) -> Option<Landscape> {
        let scenes = window.use_asset::<Self>(&(), cx)??;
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
        (true, true) => (0.26, 0.08),
        (true, false) => (0.37, 0.12),
        (false, true) => (0.45, 0.08),
        (false, false) => (0.56, 0.15),
    };
    wash(rgba(sky).alpha(top), bottom.alpha(base))
}

pub fn backdrop(p: Palette, window: &mut Window, cx: &mut App) -> Div {
    let layer = div().absolute().inset_0().overflow_hidden();
    let scene = enabled().then(|| Landscapes::current(p, window, cx)).flatten();
    #[cfg(target_os = "macos")]
    if system::begin(p, scene.as_ref(), window, cx) {
        return layer.bg(scene_tint(p)).child(canvas(|_, _, _| (), |_, _, window, cx| {
            system::present(window, cx);
        }).size_full());
    }
    if !enabled() {
        return layer.bg(rgba(p.canvas()));
    }
    layer
        .bg(rgba(p.canvas()).alpha(0.78))
        .children(scene.map(|scene| img(scene.clear).absolute().size_full().object_fit(ObjectFit::Cover).opacity(0.93)))
        .child(div().absolute().inset_0().bg(scene_tint(p)))
}

// 网页的 backdrop-filter 无法模糊 WKWebView 下方的原生图层，直接铺对齐窗口的磨砂纹理。
pub fn web_frost(p: Palette) -> Option<impl IntoElement> {
    (p.glass == GlassMode::Frosted && enabled()).then(|| {
        canvas(
            move |_, window, cx| Landscapes::current(p, window, cx),
            move |bounds, scene, window, _| {
                let Some(scene) = scene else { return };
                let viewport = Bounds::new(Point::default(), window.viewport_size());
                let photo = ObjectFit::Cover.get_bounds(viewport, scene.clear.size(0));
                let _ = window.paint_image(bounds, photo, px(0.).into(), scene.frost, 0, false);
                window.paint_quad(fill(bounds, scene_tint(p)));
            },
        )
        .absolute()
        .inset_0()
    })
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
        let highlight = if opposite { 0xd5faffc4 } else { 0xffffffef };
        window.paint_path(path, if dark { rgba(highlight).alpha(0.54) } else { rgba(highlight) });
    }
}

fn lens(bounds: Bounds<Pixels>, scene: Landscape, p: Palette, coat: Background, window: &mut Window) {
    if bounds.size.width <= px(7.) || bounds.size.height <= px(7.) {
        return;
    }
    let viewport = Bounds::new(Point::default(), window.viewport_size());
    let photo = ObjectFit::Cover.get_bounds(viewport, scene.clear.size(0));
    let clear = liquid(p);
    let rim = if clear { LIQUID } else { FROSTED };
    let radius = px(radius(p));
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
        let _ = window.paint_image(bounds, bounds, radius.into(), scene.reflection, 0, false);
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

#[derive(Clone, Copy, PartialEq)]
enum Pane {
    Content,
    Reading,
    Dialog,
}

pub fn panel(p: Palette) -> Div {
    surface(p, Pane::Content)
}

// 弹窗必须遮住已绘制的 GPUI 内容，继续使用前景画布。
pub fn dialog(p: Palette) -> Div {
    surface(p, Pane::Dialog)
}

fn surface(p: Palette, kind: Pane) -> Div {
    // 玻璃中央使用均匀透光的单色层，避免渐变抖动叠在雪景上形成网纹。
    let (base, opacity) = match (p.theme.is_dark(), liquid(p)) {
        (true, true) => (p.bg, 0.34),
        (true, false) => (p.bg, 0.41),
        (false, true) => (p.surface, 0.21),
        (false, false) => (p.surface, 0.37),
    };
    panel_with_tint(p, rgba(base).alpha(opacity).into(), kind)
}

/// 设置面板直接承载小字，限制背景明暗起伏，保留边缘折射和山景轮廓。
pub fn reading_panel(p: Palette) -> Div {
    let base = if p.theme.is_dark() { p.bg } else { 0xfafdffff };
    let opacity = match (p.theme.is_dark(), liquid(p)) {
        (true, true) => 0.62,
        (true, false) => 0.67,
        (false, true) => 0.39,
        (false, false) => 0.53,
    };
    panel_with_tint(p, rgba(base).alpha(opacity).into(), Pane::Reading)
}

fn panel_with_tint(p: Palette, coat: Background, kind: Pane) -> Div {
    let panel = div().relative().rounded(px(radius(p))).border_1();
    // GPUI 外投影会填满整块面板，叠在 AppKit 之上会压暗透射光。
    #[cfg(target_os = "macos")]
    if kind != Pane::Dialog && system::available(p) {
        return panel.border_color(rgba(0)).child(canvas(
            move |bounds, window, cx| system::place(bounds, p, window, cx),
            move |bounds, placed, window, cx| {
                if !placed {
                    window.paint_quad(fill(bounds, toolbar(p)).corner_radii(px(radius(p))));
                    if let Some(scene) = Landscapes::current(p, window, cx) {
                        lens(bounds, scene, p, coat, window);
                    }
                    return;
                }
                // 仅给文字补一层薄底，保留 AppKit 的高光和折射。
                let (color, alpha) = match (p.theme.is_dark(), kind == Pane::Reading) {
                    (true, true) => (p.bg, 0.46),
                    (true, false) => (p.bg, 0.28),
                    (false, true) => (p.surface, 0.16),
                    (false, false) => (p.surface, 0.07),
                };
                window.paint_quad(fill(bounds, rgba(color).alpha(alpha)).corner_radii(px(radius(p))));
            },
        ).absolute().inset_0());
    }
    let panel = panel.border_color(rgba(p.border)).shadow(vec![BoxShadow {
        color: rgba(if p.theme.is_dark() { 0x01031559 } else { 0x16396138 }).into(),
        offset: point(px(0.0), px(5.0)),
        blur_radius: px(14.0),
        spread_radius: px(-4.0),
        inset: false,
    }]);
    if !enabled() {
        return panel.bg(rgba(p.surface));
    }
    panel.bg(toolbar(p)).child(
        canvas(
            move |_, window, cx| Landscapes::current(p, window, cx),
            move |bounds, scene, window, _| {
                if let Some(scene) = scene {
                    lens(bounds, scene, p, coat, window);
                }
            },
        )
        .absolute()
        .inset_0(),
    )
}

pub fn paper(p: Palette) -> Background {
    let base = if p.theme.is_dark() { p.surface_3 } else { p.surface };
    rgba(base).alpha(if liquid(p) && !p.theme.is_dark() { 0.49 } else { 0.63 }).into()
}

#[cfg(test)]
mod tests {
    use super::{Bounds, Landscapes, point, px, refract, size};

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
