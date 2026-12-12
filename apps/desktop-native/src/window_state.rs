//! 记住主窗口的大小和位置：存在数据目录的 `native-window.json`，只和这台电脑的屏幕有关，不随偏好同步。
//! 坐标相对窗口所在的显示器（GPUI 的约定），所以同时记下是哪块显示器。

use std::cell::Cell;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::Duration;

use gpui_kit::*;
use serde_json::{Value, json};
use you_brain_desktop_core::geometry::PxRect;

const FILE: &str = "native-window.json";
/// 拖动、缩放时一直有事件，停下来这么久才写一次。
const SETTLE: Duration = Duration::from_millis(400);
/// 比这还小的不恢复（文件坏了，或误缩成一小条）。
const MIN_WIDTH: f64 = 400.0;
const MIN_HEIGHT: f64 = 300.0;

#[derive(Clone, Debug, PartialEq)]
struct Saved {
    display: Option<String>,
    rect: PxRect,
}

fn parse(text: &str) -> Option<Saved> {
    let value: Value = serde_json::from_str(text).ok()?;
    let number = |key: &str| value.get(key).and_then(Value::as_f64);
    let rect = PxRect { x: number("x")?, y: number("y")?, width: number("width")?, height: number("height")? };
    (rect.width >= MIN_WIDTH && rect.height >= MIN_HEIGHT).then(|| Saved { display: value.get("display").and_then(Value::as_str).map(str::to_string), rect })
}

fn serialize(saved: &Saved) -> String {
    let PxRect { x, y, width, height } = saved.rect;
    json!({ "display": saved.display, "x": x, "y": y, "width": width, "height": height }).to_string()
}

/// 让窗口整个落在屏幕可用区域里：分辨率变小、程序坞换位置后也不会跑到外面够不着。
fn fit(rect: PxRect, area: PxRect) -> PxRect {
    let width = rect.width.min(area.width);
    let height = rect.height.min(area.height);
    PxRect {
        x: rect.x.clamp(area.x, area.x + area.width - width),
        y: rect.y.clamp(area.y, area.y + area.height - height),
        width,
        height,
    }
}

/// 原来那块显示器不在了：大小尽量不变，放到现在的屏幕中间。
fn center(rect: PxRect, area: PxRect) -> PxRect {
    let width = rect.width.min(area.width);
    let height = rect.height.min(area.height);
    PxRect { x: area.x + (area.width - width) / 2.0, y: area.y + (area.height - height) / 2.0, width, height }
}

fn to_rect(bounds: Bounds<Pixels>) -> PxRect {
    let number = |value: Pixels| f64::from(f32::from(value));
    PxRect { x: number(bounds.origin.x), y: number(bounds.origin.y), width: number(bounds.size.width), height: number(bounds.size.height) }
}

fn to_bounds(rect: PxRect) -> Bounds<Pixels> {
    Bounds { origin: point(px(rect.x as f32), px(rect.y as f32)), size: size(px(rect.width as f32), px(rect.height as f32)) }
}

/// 上次的窗口位置和所在显示器；没存过、读不出来时为 None（用默认大小居中）。
pub fn restore(data_dir: &Path, cx: &App) -> Option<(Bounds<Pixels>, Option<DisplayId>)> {
    let saved = parse(&std::fs::read_to_string(data_dir.join(FILE)).ok()?)?;
    let same = saved.display.as_ref().and_then(|uuid| cx.displays().into_iter().find(|display| display.uuid().is_ok_and(|id| &id.to_string() == uuid)));
    match same {
        Some(display) => Some((to_bounds(fit(saved.rect, to_rect(display.visible_bounds()))), Some(display.id()))),
        None => Some((to_bounds(center(saved.rect, to_rect(cx.primary_display()?.visible_bounds()))), None)),
    }
}

/// 主窗口移动、缩放或换了显示器，停下来后存一次。全屏时不存，下次回到全屏前的大小。
pub fn track<T: 'static>(data_dir: PathBuf, window: &mut Window, cx: &mut Context<T>) {
    let latest = Rc::new(Cell::new(0u64));
    cx.observe_window_bounds(window, move |_, window, cx| {
        let mine = latest.get() + 1;
        latest.set(mine);
        let (latest, path) = (latest.clone(), data_dir.join(FILE));
        cx.spawn_in(window, async move |_, cx| {
            cx.background_executor().timer(SETTLE).await;
            if latest.get() != mine {
                return;
            }
            let _ = cx.update(|window, cx| {
                let WindowBounds::Windowed(bounds) = window.window_bounds() else { return };
                // 大小取内容区，和开窗时要的大小是同一个口径。
                let rect = to_rect(Bounds { origin: bounds.origin, size: window.viewport_size() });
                let display = window.display(cx).and_then(|display| display.uuid().ok()).map(|uuid| uuid.to_string());
                if let Err(error) = write(&path, &serialize(&Saved { display, rect })) {
                    eprintln!("u-brain-native: 窗口位置没存下来：{error}");
                }
            });
        })
        .detach();
    })
    .detach();
}

/// 先写临时文件再改名，中途退出不会留下半截文件。
fn write(path: &Path, text: &str) -> std::io::Result<()> {
    let temp = path.with_extension("json.tmp");
    std::fs::write(&temp, text)?;
    std::fs::rename(&temp, path)
}

#[cfg(test)]
mod tests {
    use super::{PxRect, Saved, center, fit, parse, serialize};

    fn rect(x: f64, y: f64, width: f64, height: f64) -> PxRect {
        PxRect { x, y, width, height }
    }

    const AREA: PxRect = PxRect { x: 0.0, y: 39.0, width: 1710.0, height: 1073.0 };

    #[test]
    fn saved_state_round_trips_and_bad_files_are_ignored() {
        let saved = Saved { display: Some("ABC".into()), rect: rect(5.0, 76.0, 1500.5, 900.0) };
        assert_eq!(parse(&serialize(&saved)), Some(saved));
        let unknown = Saved { display: None, rect: rect(-10.0, 0.0, 800.0, 600.0) };
        assert_eq!(parse(&serialize(&unknown)), Some(unknown));
        for bad in ["", "{", "{}", r#"{"x":0,"y":0,"width":"1","height":900}"#, r#"{"x":0,"y":0,"width":20,"height":900}"#, r#"{"x":0,"y":0,"width":900,"height":-1}"#] {
            assert_eq!(parse(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_window_that_still_fits_comes_back_unchanged() {
        assert_eq!(fit(rect(100.0, 80.0, 1200.0, 800.0), AREA), rect(100.0, 80.0, 1200.0, 800.0));
        assert_eq!(fit(AREA, AREA), AREA);
    }

    #[test]
    fn a_window_outside_the_screen_is_moved_back_and_shrunk() {
        assert_eq!(fit(rect(1600.0, -50.0, 1200.0, 800.0), AREA), rect(510.0, 39.0, 1200.0, 800.0));
        assert_eq!(fit(rect(-300.0, 900.0, 3000.0, 2000.0), AREA), AREA);
    }

    #[test]
    fn without_its_display_the_window_keeps_its_size_and_is_centered() {
        assert_eq!(center(rect(2000.0, 10.0, 1310.0, 873.0), AREA), rect(200.0, 139.0, 1310.0, 873.0));
        assert_eq!(center(rect(0.0, 0.0, 3000.0, 500.0), AREA), rect(0.0, 325.5, 1710.0, 500.0));
    }
}
