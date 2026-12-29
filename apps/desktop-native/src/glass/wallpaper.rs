//! 本机背景只保存一份。文件内容是模式标记或已缩放、去掉元数据的 JPEG。
//! 图片与路径都不进入网页或同步偏好。
use super::Landscapes;
use crate::{settings, theme::Palette, todos::widgets::segmented, topbar::Language};
use futures::{StreamExt, channel::mpsc};
use gpui_kit::{AnyWindowHandle, App, Div, Global, PathPromptOptions, PromptLevel, Window};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use std::{
    io::{self, Read, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::Arc,
};

const FILE: &str = "native-wallpaper";
const MAX_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Default,
    Custom,
    Off,
}

impl Mode {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "default" => Some(Self::Default),
            "custom" => Some(Self::Custom),
            "off" => Some(Self::Off),
            _ => None,
        }
    }
    pub fn key(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Custom => "custom",
            Self::Off => "off",
        }
    }
}

struct Selection {
    mode: Mode,
    source: Option<PathBuf>,
    language: Language,
    window: AnyWindowHandle,
}

pub struct Wallpaper {
    pub mode: Mode,
    pub(super) custom: Option<Arc<Landscapes>>,
    changes: mpsc::UnboundedSender<Selection>,
}
impl Global for Wallpaper {}

fn read(path: &Path) -> io::Result<Vec<u8>> {
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(bytes)
}

fn photo(bytes: &[u8]) -> Option<DynamicImage> {
    let reader = ImageReader::new(io::Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    if !matches!(
        reader.format()?,
        ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP
    ) {
        return None;
    }
    let mut decoder = reader.into_decoder().ok()?;
    let (w, h) = decoder.dimensions();
    if w == 0
        || h == 0
        || w.max(h) > 16384
        || u64::from(w) * u64::from(h) > 50_000_000
        || decoder.total_bytes() > 200_000_000
    {
        return None;
    }
    let orientation = decoder.orientation().ok()?;
    let mut photo = DynamicImage::from_decoder(decoder).ok()?;
    photo.apply_orientation(orientation);
    // JPEG 不支持透明度。先合成到中性底色，避免暴露透明像素中隐藏的 RGB。
    if photo.color().has_alpha() {
        let mut rgba = photo.into_rgba8();
        for pixel in rgba.pixels_mut() {
            let a = u16::from(pixel[3]);
            for channel in &mut pixel.0[..3] {
                *channel = ((u16::from(*channel) * a + 128 * (255 - a) + 127) / 255) as u8;
            }
            pixel[3] = 255;
        }
        photo = DynamicImage::ImageRgba8(rgba);
    }
    if photo.width() > 2560 || photo.height() > 1600 {
        photo = photo.resize(2560, 1600, image::imageops::FilterType::Triangle);
    }
    Some(photo)
}

fn restore(path: &Path) -> (Mode, Option<Arc<Landscapes>>) {
    match read(path).as_deref() {
        Ok(b"off") => (Mode::Off, None),
        Ok(b"default") => (Mode::Default, None),
        Ok(bytes) if let Some(photo) = photo(bytes) => (
            Mode::Custom,
            Some(Landscapes::from_photo(photo.into_rgba8())),
        ),
        _ => (Mode::Default, None),
    }
}

fn save(path: &Path, mode: Mode, source: Option<&Path>) -> io::Result<Option<Arc<Landscapes>>> {
    let mut bytes = Vec::new();
    let mut scenes = None;
    match mode {
        Mode::Custom => {
            let data = read(source.ok_or(io::ErrorKind::InvalidInput)?)?;
            let photo = photo(&data).ok_or(io::ErrorKind::InvalidData)?.into_rgb8();
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 92)
                .encode_image(&photo)
                .map_err(io::Error::other)?;
            scenes = Some(Landscapes::from_photo(
                DynamicImage::ImageRgb8(photo).into_rgba8(),
            ));
        }
        _ => bytes.extend_from_slice(mode.key().as_bytes()),
    }
    // 解码和写入全部成功后才替换旧选择。由后台任务按选择顺序写入。
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    let mut out = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)?;
    if let Err(error) = out
        .write_all(&bytes)
        .and_then(|_| std::fs::rename(&tmp, path))
    {
        let _ = std::fs::remove_file(tmp);
        return Err(error);
    }
    Ok(scenes)
}

pub fn init(dir: &Path, cx: &mut App) {
    let path = dir.join(FILE);
    let (changes, mut pending) = mpsc::unbounded::<Selection>();
    cx.set_global(Wallpaper {
        mode: Mode::Off,
        custom: None,
        changes,
    });
    cx.spawn(async move |cx| {
        let initial = path.clone();
        let (mode, custom) = cx
            .background_executor()
            .spawn(async move { restore(&initial) })
            .await;
        cx.update(|cx| apply(mode, custom, cx));
        // 恢复与导入共用同一队列。处理大图时选择“无背景图”也不会被丢弃或覆盖。
        while let Some(Selection {
            mode,
            source,
            language,
            window,
        }) = pending.next().await
        {
            if mode != Mode::Custom && cx.read_global::<Wallpaper, _>(|state, _| state.mode == mode)
            {
                continue;
            }
            let path = path.clone();
            let result = cx
                .background_executor()
                .spawn(async move { save(&path, mode, source.as_deref()) })
                .await;
            cx.update(|cx| match result {
                Ok(custom) => apply(mode, custom, cx),
                Err(_) => {
                    let _ = window.update(cx, |_, window, cx| {
                        let message = settings::t(language, "wallpaperError", &[]);
                        let _answer =
                            window.prompt(PromptLevel::Warning, &message, None, &["OK"], cx);
                    });
                }
            });
        }
    })
    .detach();
}

fn apply(mode: Mode, custom: Option<Arc<Landscapes>>, cx: &mut App) {
    let state = cx.global_mut::<Wallpaper>();
    state.mode = mode;
    if let Some(old) = std::mem::replace(&mut state.custom, custom) {
        for scene in [&old.day, &old.night] {
            for image in [&scene.clear, &scene.frost, &scene.reflection] {
                cx.drop_image(image.clone(), None);
            }
        }
    }
    cx.refresh_windows();
}

pub fn choose(mode: Mode, language: Language, window: &mut Window, cx: &mut App) {
    let changes = cx.global::<Wallpaper>().changes.clone();
    let mut selection = Selection {
        mode,
        source: None,
        language,
        window: window.window_handle(),
    };
    if mode != Mode::Custom {
        let _ = changes.unbounded_send(selection);
        return;
    }
    let pick = cx.prompt_for_paths(PathPromptOptions {
        files: true,
        directories: false,
        multiple: false,
        prompt: Some(settings::t(language, "wallpaperPick", &[]).into()),
    });
    cx.spawn(async move |_| {
        if let Ok(Ok(Some(mut paths))) = pick.await
            && paths.len() == 1
        {
            selection.source = paths.pop();
            let _ = changes.unbounded_send(selection);
        }
    })
    .detach();
}

pub fn control(id: &'static str, language: Language, palette: Palette, cx: &App) -> Div {
    let current = cx.global::<Wallpaper>().mode;
    let text = |key| settings::t(language, key, &[]);
    segmented(
        id,
        &[
            (Mode::Default, text("wallpaperDefault")),
            (
                Mode::Custom,
                text(if current == Mode::Custom {
                    "wallpaperReplace"
                } else {
                    "wallpaperPick"
                }),
            ),
            (Mode::Off, text("wallpaperOff")),
        ],
        &current,
        palette,
        move |mode, window, cx| choose(mode, language, window, cx),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_copy_survives_source_removal_and_bad_replacement() {
        let dir = std::env::temp_dir().join(format!("ub-wallpaper-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join(FILE);
        let input = dir.join("source.png");
        image::RgbImage::new(480, 270).save(&input).unwrap();
        assert!(save(&path, Mode::Custom, Some(&input)).unwrap().is_some());
        std::fs::remove_file(&input).unwrap();
        assert_eq!(restore(&path).0, Mode::Custom);
        std::fs::write(&input, b"broken").unwrap();
        assert!(save(&path, Mode::Custom, Some(&input)).is_err());
        assert_eq!(restore(&path).0, Mode::Custom);
        for mode in [Mode::Off, Mode::Default] {
            assert!(save(&path, mode, None).unwrap().is_none());
            assert_eq!(restore(&path).0, mode);
        }
        assert_eq!(restore(&input).0, Mode::Default);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn transparent_pixels_are_flattened_before_encoding() {
        let mut png = io::Cursor::new(Vec::new());
        let image = image::RgbaImage::from_pixel(1, 1, image::Rgba([255, 0, 42, 0]));
        image.write_to(&mut png, ImageFormat::Png).unwrap();
        assert_eq!(
            photo(png.get_ref()).unwrap().into_rgb8().get_pixel(0, 0).0,
            [128; 3]
        );
    }

    #[test]
    fn scaled_background_preserves_aspect_ratio() {
        let mut png = io::Cursor::new(Vec::new());
        image::RgbImage::new(3000, 300)
            .write_to(&mut png, ImageFormat::Png)
            .unwrap();
        let scaled = photo(png.get_ref()).unwrap();
        assert_eq!((scaled.width(), scaled.height()), (2560, 256));
        assert!(photo(b"not an image").is_none());
        assert_eq!(Mode::parse("/tmp/file.jpg"), None);
    }
}
