//! 只在值变化时请求新帧。连续经过几行时从当前像素位置接着走。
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
    from_stretch: f32,
    target: f32,
}

const DURATION: Duration = Duration::from_millis(210);

#[derive(Default, Clone, Copy)]
pub(crate) struct Frame {
    pub value: f32,
    pub stretch: f32,
    pub running: bool,
}

impl Motion {
    pub fn at(value: f32) -> Self {
        Self { from: value, target: value, ..Self::default() }
    }

    pub fn frame(self, now: Instant) -> Frame {
        let Some(start) = self.start else {
            return Frame { value: self.target, ..Frame::default() };
        };
        let t = (now.saturating_duration_since(start).as_secs_f32() / DURATION.as_secs_f32()).min(1.0);
        let delta = self.target - self.from;
        let ease = 1.0 - (1.0 - t).powi(3);
        let peak = (delta.abs() * 0.22).min(20.0);
        Frame {
            value: self.from + delta * ease,
            stretch: (self.from_stretch * (1.0 - ease) + peak * 4.0 * ease * (1.0 - ease)).min(20.0),
            running: t < 1.0,
        }
    }

    pub fn move_to(&mut self, target: f32, now: Instant, reduced: bool) -> Frame {
        if reduced {
            *self = Self::at(target);
        } else if target != self.target {
            let current = self.frame(now);
            *self = Self { start: Some(now), from: current.value, from_stretch: current.stretch, target };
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
        assert!(in_flight.stretch > 0.0 && in_flight.stretch <= 20.0);
        let reversed = position.move_to(20.0, middle, false);
        assert_eq!((reversed.value, reversed.stretch), (in_flight.value, in_flight.stretch));
        let end = position.frame(middle + DURATION);
        assert!(!end.running);
        assert_eq!((end.value, end.stretch), (20.0, 0.0));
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
