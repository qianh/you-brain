//! 终端的周边接口：上报正在查看的会话、粘贴图片、保存字号（网页 `deck-terminal-viewing.ts`、
//! `deckTty7PasteImage`、ui-prefs）。都是阻塞调用，放在后台线程里跑。

use serde_json::{Value, json};
use you_brain_desktop_core::client::LoopbackClient;

use super::appearance::FONT_SIZE_KEY;

/// 整屏终端每隔这么久报一次「正在看的会话」；daemon 15 秒不更新就当没人在看。
pub const VIEWING_REPORT: std::time::Duration = std::time::Duration::from_secs(5);

/// 此刻算不算「正在看」某个会话：有会话显示着、窗口有焦点、窗口可见。
pub fn viewing_target(active: Option<u32>, window_focused: bool, visible: bool) -> Option<u32> {
    active.filter(|_| window_focused && visible)
}

pub fn with_device(path: &str, device_id: Option<&str>) -> String {
    match device_id {
        Some(device) => format!("{path}?deviceId={}", crate::palette::items::encode_component(device)),
        None => path.to_string(),
    }
}

pub fn report_viewing(client: &LoopbackClient, pane: Option<u32>, device_id: Option<&str>) -> Result<(), String> {
    client
        .send_json("POST", &with_device("/api/deck/tty7/viewing", device_id), &json!({ "pane": pane }))
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// daemon 只收这几种；网页版由浏览器读剪贴板时已转好，原生这边要自己转。
const UPLOADABLE: [&str; 4] = ["image/png", "image/jpeg", "image/webp", "image/gif"];

/// macOS 截图放进剪贴板的常常只有 TIFF：daemon 不收的格式先转成 PNG。
pub fn uploadable(content_type: &str, bytes: Vec<u8>) -> Result<(String, Vec<u8>), String> {
    if UPLOADABLE.contains(&content_type) {
        return Ok((content_type.to_string(), bytes));
    }
    let image = image::load_from_memory(&bytes).map_err(|_| format!("不支持的图片类型：{content_type}"))?;
    let mut png = Vec::new();
    image
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .map_err(|error| format!("图片转 PNG 失败：{error}"))?;
    Ok(("image/png".to_string(), png))
}

/// 按扩展名认出图片文件；认不出的（含 HEIC 这类转不了的）返回 None。
pub fn image_kind(path: &std::path::Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "tif" | "tiff" => "image/tiff",
        "bmp" => "image/bmp",
        _ => return None,
    })
}

/// 存成会话那台机器上的临时文件，返回路径（粘贴进终端的就是这个路径）。
pub fn paste_image(client: &LoopbackClient, content_type: &str, bytes: &[u8], device_id: Option<&str>) -> Result<String, String> {
    let body = client
        .post_bytes(&with_device("/api/deck/tty7/paste-image", device_id), content_type, bytes)
        .map_err(|error| error.to_string())?;
    body.get("path").and_then(Value::as_str).map(str::to_string).ok_or_else(|| "保存图片失败".to_string())
}

/// 用户调过的字号写回 ui-prefs；`None` 表示恢复跟随 tty7。
pub fn save_font_size(client: &LoopbackClient, size: Option<f32>) -> Result<(), String> {
    let patch = match size {
        Some(size) => json!({ "set": { FONT_SIZE_KEY: format!("{}", size.round() as i64) } }),
        None => json!({ "remove": [FONT_SIZE_KEY] }),
    };
    client.send_json("PUT", "/api/ui-prefs", &patch).map(|_| ()).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_files_by_extension() {
        use std::path::Path;
        assert_eq!(image_kind(Path::new("/tmp/截屏 2026-12-08 11.30.PNG")), Some("image/png"));
        assert_eq!(image_kind(Path::new("/tmp/a.jpeg")), Some("image/jpeg"));
        assert_eq!(image_kind(Path::new("/tmp/a.tif")), Some("image/tiff"));
        assert_eq!(image_kind(Path::new("/tmp/a.heic")), None);
        assert_eq!(image_kind(Path::new("/tmp/notes.txt")), None);
        assert_eq!(image_kind(Path::new("/tmp/png")), None);
    }

    #[test]
    fn tiff_becomes_png_and_png_passes_through() {
        let pixel = image::RgbaImage::from_pixel(2, 2, image::Rgba([16, 16, 20, 255]));
        let mut tiff = Vec::new();
        image::DynamicImage::ImageRgba8(pixel)
            .write_to(&mut std::io::Cursor::new(&mut tiff), image::ImageFormat::Tiff)
            .unwrap();
        let (kind, png) = uploadable("image/tiff", tiff).unwrap();
        assert_eq!(kind, "image/png");
        assert!(png.starts_with(b"\x89PNG"));
        let decoded = image::load_from_memory(&png).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (2, 2));

        let (kind, same) = uploadable("image/png", png.clone()).unwrap();
        assert_eq!((kind.as_str(), same), ("image/png", png));
        assert!(uploadable("image/tiff", b"not an image".to_vec()).unwrap_err().contains("image/tiff"));
    }

    #[test]
    fn viewing_needs_focus_and_visibility() {
        assert_eq!(viewing_target(Some(3), true, true), Some(3));
        assert_eq!(viewing_target(Some(3), false, true), None);
        assert_eq!(viewing_target(Some(3), true, false), None);
        assert_eq!(viewing_target(None, true, true), None);
    }

    #[test]
    fn device_goes_into_the_query() {
        assert_eq!(with_device("/api/x", None), "/api/x");
        assert_eq!(with_device("/api/x", Some("mac b")), "/api/x?deviceId=mac%20b");
    }
}
