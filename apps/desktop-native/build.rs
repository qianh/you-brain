fn main() {
    // 找 sidecar 时要用目标平台三元组（和 Tauri 壳的 build.rs 一样）。
    let target = std::env::var("TARGET").unwrap_or_default();
    println!("cargo:rustc-env=YOU_BRAIN_TARGET_TRIPLE={target}");
}
