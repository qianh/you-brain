//! 分段导航选中底块的滑动（网页 `segmented.css`：`transition: transform, width var(--ease-pop)`，
//! 160ms `cubic-bezier(0.2, 0.8, 0.2, 1)`）。

use std::time::{Duration, Instant};

const DURATION: Duration = Duration::from_millis(160);

/// 底块的横向位置和宽度。
pub type Span = (f32, f32);

#[derive(Default)]
pub struct Slide {
    selected: Option<usize>,
    from: Span,
    to: Span,
    started: Option<Instant>,
}

impl Slide {
    /// 按当前选中项和量到的各项位置更新，返回这一帧底块画在哪里；没有选中项时不画。
    pub fn update(&mut self, selected: Option<usize>, spans: &[Span], now: Instant) -> Option<Span> {
        let Some((index, target)) = selected.and_then(|index| Some((index, *spans.get(index)?))) else {
            // 离开分段里的页面（搜索、设置）后底块消失，回来时直接出现，不从旧位置滑过来。
            *self = Self::default();
            return None;
        };
        match self.selected {
            None => (self.from, self.to) = (target, target),
            Some(previous) if previous != index => {
                self.from = self.at(now);
                self.to = target;
                self.started = Some(now);
            }
            // 同一项但量到的位置变了（窗口缩放、文字收起）：滑动中改终点，静止时直接跟过去。
            _ if self.to != target => {
                self.to = target;
                if !self.animating(now) {
                    self.from = target;
                }
            }
            _ => {}
        }
        self.selected = Some(index);
        Some(self.at(now))
    }

    pub fn animating(&self, now: Instant) -> bool {
        self.started.is_some_and(|started| now.saturating_duration_since(started) < DURATION)
    }

    fn at(&self, now: Instant) -> Span {
        if !self.animating(now) {
            return self.to;
        }
        let elapsed = now.saturating_duration_since(self.started.unwrap_or(now));
        let progress = ease(elapsed.as_secs_f32() / DURATION.as_secs_f32());
        let mix = |from: f32, to: f32| from + (to - from) * progress;
        (mix(self.from.0, self.to.0), mix(self.from.1, self.to.1))
    }
}

/// `cubic-bezier(0.2, 0.8, 0.2, 1)`：先按横轴二分求曲线参数，再取纵轴。
fn ease(x: f32) -> f32 {
    if x <= 0.0 || x >= 1.0 {
        return x.clamp(0.0, 1.0);
    }
    let curve = |a: f32, b: f32, t: f32| 3.0 * a * t * (1.0 - t) * (1.0 - t) + 3.0 * b * t * t * (1.0 - t) + t * t * t;
    let (mut low, mut high) = (0.0_f32, 1.0_f32);
    for _ in 0..24 {
        let middle = (low + high) / 2.0;
        if curve(0.2, 0.2, middle) < x { low = middle } else { high = middle }
    }
    curve(0.8, 1.0, (low + high) / 2.0)
}

#[cfg(test)]
mod tests {
    use super::{Slide, ease};
    use std::time::{Duration, Instant};

    const SPANS: [(f32, f32); 3] = [(2.0, 80.0), (84.0, 60.0), (146.0, 70.0)];

    #[test]
    fn eases_from_start_to_end_without_going_back() {
        assert!(ease(0.0).abs() < 0.001);
        assert!((ease(1.0) - 1.0).abs() < 0.001);
        let samples: Vec<f32> = (0..=20).map(|step| ease(step as f32 / 20.0)).collect();
        assert!(samples.windows(2).all(|pair| pair[1] >= pair[0]));
        // 这条曲线前段很快。
        assert!(ease(0.25) > 0.6);
    }

    #[test]
    fn appears_in_place_then_slides_to_the_next_tab() {
        let start = Instant::now();
        let mut slide = Slide::default();
        assert_eq!(slide.update(Some(0), &SPANS, start), Some(SPANS[0]));
        assert!(!slide.animating(start));
        assert_eq!(slide.update(Some(2), &SPANS, start), Some(SPANS[0]));
        let middle = slide.update(Some(2), &SPANS, start + Duration::from_millis(40)).unwrap();
        assert!(middle.0 > SPANS[0].0 && middle.0 < SPANS[2].0);
        assert_eq!(slide.update(Some(2), &SPANS, start + Duration::from_millis(200)), Some(SPANS[2]));
    }

    #[test]
    fn disappears_without_a_tab_and_does_not_slide_back_in() {
        let start = Instant::now();
        let mut slide = Slide::default();
        slide.update(Some(0), &SPANS, start);
        assert_eq!(slide.update(None, &SPANS, start), None);
        assert_eq!(slide.update(Some(1), &SPANS, start), Some(SPANS[1]));
        assert!(!slide.animating(start));
        // 还没量到位置时不画。
        assert_eq!(slide.update(Some(1), &[], start), None);
    }

    #[test]
    fn follows_resizes_without_restarting() {
        let start = Instant::now();
        let mut slide = Slide::default();
        slide.update(Some(1), &SPANS, start);
        let wider = [SPANS[0], (84.0, 90.0), SPANS[2]];
        assert_eq!(slide.update(Some(1), &wider, start), Some((84.0, 90.0)));
        assert!(!slide.animating(start));
    }
}
