fn main() {
    // The Windows resource embeds this file. Watch it so `pnpm tauri icon`
    // cannot leave a stale executable icon behind Cargo's build cache.
    println!("cargo:rerun-if-changed=icons/icon.ico");
    tauri_build::build()
}
