//! 只在值变化时请求新帧。中途切换目标时从当前显示值继续。
use std::time::{Duration, Instant};

#[cfg(target_os = "macos")]
pub(crate) fn reduced() -> bool {
    objc2_app_kit::NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceMotion()
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn reduced() -> bool { false }

#[derive(Default, Clone, Copy)]
pub(crate) struct Motion {
    start: Option<Instant>,
    from: f32,
    target: f32,
    slide: bool,
}

const DURATION: Duration = Duration::from_millis(210);
const SLIDE: Duration = Duration::from_millis(360);

#[derive(Default, Clone, Copy)]
pub(crate) struct Frame {
    pub value: f32,
    pub running: bool,
}

impl Motion {
    pub fn at(value: f32) -> Self {
        Self { from: value, target: value, ..Self::default() }
    }

    pub fn slide(value: f32) -> Self {
        Self { slide: true, ..Self::at(value) }
    }

    pub fn frame(self, now: Instant) -> Frame {
        let Some(start) = self.start else {
            return Frame { value: self.target, ..Frame::default() };
        };
        let duration = if self.slide { SLIDE } else { DURATION };
        let t = (now.saturating_duration_since(start).as_secs_f32() / duration.as_secs_f32()).min(1.0);
        let delta = self.target - self.from;
        let ease = if self.slide { t * t * (3.0 - 2.0 * t) } else { 1.0 - (1.0 - t).powi(3) };
        Frame {
            value: self.from + delta * ease,
            running: t < 1.0,
        }
    }

    pub fn move_to(&mut self, target: f32, now: Instant, reduced: bool) -> Frame {
        if reduced {
            *self = Self { slide: self.slide, ..Self::at(target) };
        } else if target != self.target {
            let current = self.frame(now);
            *self = Self { start: Some(now), from: current.value, target, ..*self };
        }
        self.frame(now)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reversal_continues_from_the_displayed_position() {
        let now = Instant::now();
        let mut position = Motion::at(20.0);
        position.move_to(152.0, now, false);
        let middle = now + DURATION / 3;
        let in_flight = position.frame(middle);
        assert!(in_flight.value > 20.0 && in_flight.value < 152.0);
        let reversed = position.move_to(20.0, middle, false);
        assert_eq!(reversed.value, in_flight.value);
        let end = position.frame(middle + DURATION);
        assert!(!end.running);
        assert_eq!(end.value, 20.0);
    }

    #[test]
    fn selection_slides_gently_and_reverses_without_a_flash() {
        let now = Instant::now();
        let mut selection = Motion::slide(0.0);
        selection.move_to(1.0, now, false);
        assert!(selection.frame(now + Duration::from_millis(50)).value < 0.1);
        let middle = now + SLIDE / 2;
        assert_eq!(selection.move_to(0.0, middle, false).value, 0.5);
        assert_eq!(selection.frame(middle + SLIDE / 2).value, 0.25);
        assert_eq!(selection.frame(middle + SLIDE).value, 0.0);
    }

    #[test]
    fn reduced_motion_also_stops_an_existing_slide() {
        let now = Instant::now();
        let mut position = Motion::at(80.0);
        position.move_to(212.0, now, false);
        let end = position.move_to(212.0, now + DURATION / 4, true);
        assert_eq!(end.value, 212.0);
        assert!(!end.running);
    }
}
