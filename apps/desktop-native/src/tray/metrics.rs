//! 本机采样不依赖 daemon。CPU 和网速都使用相邻两次采样的增量。
use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::SystemTime;

type Counters = HashMap<[libc::c_char; libc::IFNAMSIZ], (u64, u64)>;

pub(crate) struct Sample {
    at: SystemTime,
    cpu: Option<[u32; 4]>,
    disk: Option<u8>,
    traffic: Option<Counters>,
}

impl Sample {
    pub(crate) fn read() -> Self {
        let disk = disk_usage();
        Self {
            at: SystemTime::now(),
            cpu: cpu_ticks(),
            disk,
            traffic: network(),
        }
    }

    pub(crate) fn title(&self, previous: Option<&Self>) -> String {
        // macOS 的 Instant 不计休眠时间。用系统时间识别长间隔，校时回拨时也重建基线。
        let interval = previous.and_then(|old| {
            let seconds = self.at.duration_since(old.at).ok()?.as_secs_f64();
            (0.5..=5.).contains(&seconds).then_some((old, seconds))
        });
        let cpu = interval.and_then(|(old, _)| cpu_usage(old.cpu?, self.cpu?));
        let rates = interval.and_then(|(old, seconds)| {
            let before = old.traffic.as_ref()?;
            let after = self.traffic.as_ref()?;
            let (mut up, mut down) = (0., 0.);
            for (name, &(sent, received)) in after {
                if let Some(&(tx, rx)) = before.get(name) {
                    up += sent.saturating_sub(tx) as f64;
                    down += received.saturating_sub(rx) as f64;
                }
            }
            Some((up / seconds, down / seconds))
        });
        title(cpu, self.disk, rates)
    }
}

fn percent(used: u64, total: u64) -> Option<u8> {
    (total > 0).then(|| (100. * used as f64 / total as f64).round() as u8)
}

fn cpu_usage(old: [u32; 4], now: [u32; 4]) -> Option<u8> {
    let delta = std::array::from_fn::<_, 4, _>(|i| u64::from(now[i].wrapping_sub(old[i])));
    let total = delta.iter().sum::<u64>();
    percent(total - delta[libc::CPU_STATE_IDLE as usize], total)
}

fn cpu_ticks() -> Option<[u32; 4]> {
    // mach_host_self 每次产生一个发送权，整个进程共用一个。
    static HOST: OnceLock<libc::mach_port_t> = OnceLock::new();
    #[allow(deprecated)]
    let host = *HOST.get_or_init(|| unsafe { libc::mach_host_self() });
    let mut ticks = [0u32; 4];
    let mut count = libc::HOST_CPU_LOAD_INFO_COUNT;
    // SAFETY: HOST_CPU_LOAD_INFO 按 user/system/idle/nice 写四个 32 位计数。
    let result = unsafe {
        libc::host_statistics(
            host,
            libc::HOST_CPU_LOAD_INFO,
            ticks.as_mut_ptr().cast(),
            &mut count,
        )
    };
    (result == libc::KERN_SUCCESS && count == 4).then_some(ticks)
}

fn disk_usage() -> Option<u8> {
    let mut info = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: 路径以 NUL 结尾，只有 statfs 成功才读取写入的结构体。
    let info = unsafe {
        if libc::statfs(c"/".as_ptr(), info.as_mut_ptr()) != 0 {
            return None;
        }
        info.assume_init()
    };
    // APFS 系统卷与数据卷共享空间，按整个启动盘对当前用户可用的块数计算。
    percent(info.f_blocks.saturating_sub(info.f_bavail), info.f_blocks)
}

fn network() -> Option<Counters> {
    let mut mib = [
        libc::CTL_NET,
        libc::PF_LINK,
        libc::NETLINK_GENERIC,
        libc::IFMIB_IFALLDATA,
        0,
        libc::IFDATA_GENERAL,
    ];
    let mut bytes = 0;
    // SAFETY: 先查询字节数，再提供同样大小的 ifmibdata 数组。接口数量变化时
    // sysctl 可能失败，不读取部分结果，下一次采样会重新查询。
    let rows = unsafe {
        let mut read = |out, len: &mut usize| {
            libc::sysctl(
                mib.as_mut_ptr(),
                mib.len() as _,
                out,
                len,
                std::ptr::null_mut(),
                0,
            )
        };
        if read(std::ptr::null_mut(), &mut bytes) != 0 {
            return None;
        }
        let size = size_of::<libc::ifmibdata>();
        let mut rows = Vec::<libc::ifmibdata>::with_capacity(bytes.div_ceil(size));
        if read(rows.as_mut_ptr().cast(), &mut bytes) != 0
            || bytes % size != 0
            || bytes / size > rows.capacity()
        {
            return None;
        }
        rows.set_len(bytes / size);
        rows
    };
    // macOS 的 Wi-Fi、有线和 USB 网卡均为 enN，不再叠加 VPN、网桥和回环的同一份流量。
    Some(
        rows.into_iter()
            .filter(|row| {
                row.ifmd_flags & libc::IFF_UP as u32 != 0
                    && row.ifmd_name.starts_with(&[b'e' as _, b'n' as _])
            })
            .map(|row| {
                (
                    row.ifmd_name,
                    (row.ifmd_data.ifi_obytes, row.ifmd_data.ifi_ibytes),
                )
            })
            .collect(),
    )
}

fn speed(bytes: Option<f64>) -> String {
    let Some(mut value) = bytes else {
        return " -- KB/s".into();
    };
    let mut unit = "KB/s";
    value /= 1024.;
    for next in ["MB/s", "GB/s", "TB/s"] {
        if value < 999.5 {
            break;
        }
        value /= 1024.;
        unit = next;
    }
    if (0.05..9.95).contains(&value) {
        format!("{value:3.1} {unit}")
    } else {
        format!("{value:3.0} {unit}")
    }
}

pub(super) fn title(cpu: Option<u8>, disk: Option<u8>, rates: Option<(f64, f64)>) -> String {
    let pct = |n: Option<u8>| n.map_or_else(|| " --".to_owned(), |v| format!("{v:3}"));
    format!(
        "{}% ↑ {}\n{}% ↓ {}",
        pct(cpu),
        speed(rates.map(|r| r.0)),
        pct(disk),
        speed(rates.map(|r| r.1))
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn aggregate_cpu_includes_nice_and_handles_rollover() {
        assert_eq!(cpu_usage([0; 4], [12, 5, 80, 3]), Some(20));
        assert_eq!(cpu_usage([u32::MAX, 0, 0, 0], [0, 0, 3, 0]), Some(25));
        assert_eq!(cpu_usage([0; 4], [0; 4]), None);
    }

    #[test]
    fn rates_ignore_new_reset_and_removed_interfaces() {
        let (a, b, c) = ([1; 16], [2; 16], [3; 16]);
        let old = Sample {
            at: SystemTime::now(),
            cpu: Some([0; 4]),
            disk: None,
            traffic: Some(HashMap::from([(a, (10, 9999)), (b, (50, 60))])),
        };
        let mut now = Sample {
            at: old.at + Duration::from_secs(2),
            cpu: Some([1, 0, 3, 0]),
            disk: Some(91),
            traffic: Some(HashMap::from([(a, (4106, 4)), (c, (123456, 7890))])),
        };
        assert_eq!(now.title(Some(&old)), " 25% ↑ 2.0 KB/s\n 91% ↓   0 KB/s");
        now.at += Duration::from_secs(10);
        assert_eq!(now.title(Some(&old)), now.title(None));
        now.at = old.at - Duration::from_secs(1);
        assert_eq!(now.title(Some(&old)), now.title(None));
    }

    #[test]
    fn speed_columns_stay_fixed_across_units() {
        assert_eq!(speed(Some(841. * 1024.)), "841 KB/s");
        assert_eq!(speed(Some(1.3 * 1024. * 1024.)), "1.3 MB/s");
        for n in [0., 0.1, 9.95, 10., 999.5, 1024., 1e6, 1e9] {
            assert_eq!(speed(Some(n * 1024.)).len(), 8);
        }
    }
}
