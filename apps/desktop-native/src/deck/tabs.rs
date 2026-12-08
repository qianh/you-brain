//! 整屏终端的标签（对应 `apps/web/src/pages/deck-terminal-tabs.ts`）：
//! `open` 是本次运行里打开过的会话，`active` 是当前显示的那个；`active` 为空表示整屏终端被「返回」收起，标签还在。

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Tabs {
    pub open: Vec<u32>,
    pub active: Option<u32>,
}

impl Tabs {
    /// 已在标签里则只切换，不在则追加到末尾并切换。
    pub fn open(&mut self, pane: u32) {
        if !self.open.contains(&pane) {
            self.open.push(pane);
        }
        self.active = Some(pane);
    }

    /// 关标签：关的是当前标签时先切右邻，没有右邻切左邻，都没有就收起。
    pub fn close(&mut self, pane: u32) {
        let Some(index) = self.open.iter().position(|item| *item == pane) else { return };
        self.open.remove(index);
        if self.active == Some(pane) {
            self.active = self.open.get(index).or_else(|| index.checked_sub(1).and_then(|left| self.open.get(left))).copied();
        }
    }

    /// 「返回」：收起整屏终端，标签保留。
    pub fn hide(&mut self) {
        self.active = None;
    }

    /// 去掉已经不存在的会话。
    pub fn prune(&mut self, live: &[u32]) {
        for pane in self.open.clone() {
            if !live.contains(&pane) {
                self.close(pane);
            }
        }
    }

    /// Ctrl+Tab 切换：首尾相接。
    pub fn cycle(&mut self, forward: bool) {
        let Some(active) = self.active else { return };
        if self.open.len() < 2 {
            return;
        }
        let Some(index) = self.open.iter().position(|item| *item == active) else { return };
        let len = self.open.len();
        let next = if forward { (index + 1) % len } else { (index + len - 1) % len };
        self.active = Some(self.open[next]);
    }
}

/// 同时连着的终端上限（含当前标签）：更早用过的只保留标签，切回时重连并回放（网页 `TERMINAL_MOUNTED_MAX`）。
pub const MOUNTED_MAX: usize = 3;

/// 最近用过的放最前，超出上限的丢掉。
pub fn touch_recent(recent: &mut Vec<u32>, pane: u32, max: usize) {
    recent.retain(|item| *item != pane);
    recent.insert(0, pane);
    recent.truncate(max);
}

/// 同 [`touch_recent`]，用于 T3 端点 id。
pub fn touch_recent_str(recent: &mut Vec<String>, id: &str, max: usize) {
    recent.retain(|item| item != id);
    recent.insert(0, id.to_string());
    recent.truncate(max);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tabs(open: &[u32], active: Option<u32>) -> Tabs {
        Tabs { open: open.to_vec(), active }
    }

    #[test]
    fn opens_and_closes_like_the_web() {
        let mut state = Tabs::default();
        state.open(3);
        state.open(5);
        state.open(3);
        assert_eq!(state, tabs(&[3, 5], Some(3)));
        state.close(3);
        assert_eq!(state, tabs(&[5], Some(5)));
        state.open(7);
        state.close(7);
        assert_eq!(state, tabs(&[5], Some(5)));
        state.close(5);
        assert_eq!(state, tabs(&[], None));
        let mut other = tabs(&[1, 2, 3], Some(1));
        other.close(2);
        assert_eq!(other, tabs(&[1, 3], Some(1)));
    }

    #[test]
    fn prunes_hides_and_cycles() {
        let mut state = tabs(&[1, 2, 3], Some(2));
        state.prune(&[1, 3]);
        assert_eq!(state, tabs(&[1, 3], Some(3)));
        state.cycle(true);
        assert_eq!(state.active, Some(1));
        state.cycle(false);
        assert_eq!(state.active, Some(3));
        state.hide();
        state.cycle(true);
        assert_eq!(state, tabs(&[1, 3], None));
    }

    #[test]
    fn keeps_recent_panes() {
        let mut recent = vec![];
        for pane in [1, 2, 3, 4, 2] {
            touch_recent(&mut recent, pane, MOUNTED_MAX);
        }
        assert_eq!(recent, vec![2, 4, 3]);
    }
}
