//! 按键上屏延迟统计（只在设置了 `U_BRAIN_TERMINAL_LATENCY` 时开），算法同网页 `deck-terminal-latency.ts`
//! 的 `summarize`：从送出输入到包含回显的那一帧开始绘制，攒够 30 次报一次中位数和 95 分位。

use std::time::Instant;

pub fn enabled() -> bool {
    std::env::var_os("U_BRAIN_TERMINAL_LATENCY").is_some()
}

/// 测延迟时自动打字的次数（`U_BRAIN_TERMINAL_LATENCY_TYPE=90`）：系统自动化按键会整串一次送进来或丢字，
/// 所以和基线一样在应用里每 80ms 走一次按键的发送路径，打完用 Ctrl+U 清掉这一行。
pub fn autotype_count() -> Option<usize> {
    if !enabled() {
        return None;
    }
    std::env::var("U_BRAIN_TERMINAL_LATENCY_TYPE").ok()?.parse().ok().filter(|count| *count > 0)
}

pub const AUTOTYPE_GAP: std::time::Duration = std::time::Duration::from_millis(80);

/// (中位数, 95 分位)，输入不能为空。
pub fn summarize(samples: &mut [f32]) -> (f32, f32) {
    samples.sort_by(f32::total_cmp);
    let n = samples.len();
    let median = if n % 2 == 1 { samples[n / 2] } else { (samples[n / 2 - 1] + samples[n / 2]) / 2.0 };
    let p95 = samples[((n as f32 * 0.95).ceil() as usize).max(1) - 1];
    (median, p95)
}

#[derive(Default)]
pub struct Probe {
    pending: Vec<Instant>,
    arrived: bool,
    samples: Vec<f32>,
}

impl Probe {
    pub fn input(&mut self) {
        self.pending.push(Instant::now());
        if self.pending.len() > 200 {
            self.pending.remove(0);
        }
    }

    pub fn output(&mut self) {
        if !self.pending.is_empty() {
            self.arrived = true;
        }
    }

    /// 每帧调用；攒够一批返回 (次数, 中位数, 95 分位)。
    pub fn frame(&mut self) -> Option<(usize, f32, f32)> {
        if !std::mem::take(&mut self.arrived) {
            return None;
        }
        let now = Instant::now();
        for at in self.pending.drain(..) {
            let ms = (now - at).as_secs_f32() * 1000.0;
            if ms < 2000.0 {
                self.samples.push(ms);
            }
        }
        if self.samples.len() < 30 {
            return None;
        }
        let n = self.samples.len();
        let (median, p95) = summarize(&mut self.samples);
        self.samples.clear();
        Some((n, median, p95))
    }
}

#[cfg(test)]
mod tests {
    use super::summarize;

    #[test]
    fn median_and_p95() {
        assert_eq!(summarize(&mut [3.0, 1.0, 2.0]), (2.0, 3.0));
        let mut many: Vec<f32> = (1..=100).map(|v| v as f32).collect();
        assert_eq!(summarize(&mut many), (50.5, 95.0));
    }
}
