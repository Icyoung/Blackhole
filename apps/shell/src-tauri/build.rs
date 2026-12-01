fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=../../horizon/native/macos/horizon.m");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=ServiceManagement");
        cc::Build::new()
            .file("../../horizon/native/macos/horizon.m")
            .flag("-fobjc-arc")
            .compile("horizon_native");
    }
    #[cfg(target_os = "macos")]
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
        link_ios_vpn();
    }
    tauri_build::build();
}

#[cfg(target_os = "macos")]
fn link_ios_vpn() {
    use std::{env, fs, os::unix::fs::symlink, path::PathBuf};
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("Cargo output directory"));
    let package = out.join("voyager-vpn");
    let sources = package.join("Sources");
    fs::create_dir_all(&sources).expect("Create Swift package directory");
    let api = out.join("tauri-api");
    if !api.exists() {
        symlink(
            env::var_os("DEP_TAURI_IOS_LIBRARY_PATH").expect("Tauri iOS API path"),
            &api,
        )
        .expect("Link Tauri Swift package");
    }
    for (input, output) in [
        ("../../voyager/native/ios/Package.swift", package.join("Package.swift")),
        (
            "../../voyager/native/ios/VoyagerVpnPlugin.swift",
            sources.join("VoyagerVpnPlugin.swift"),
        ),
        (
            "../../voyager/native/ios/VoyagerActivityAttributes.swift",
            sources.join("VoyagerActivityAttributes.swift"),
        ),
        (
            "../../voyager/native/ios/VpnPlugin.swift",
            sources.join("VpnPlugin.swift"),
        ),
    ] {
        println!("cargo:rerun-if-changed={input}");
        fs::copy(input, output).expect("Stage shared Voyager iOS VPN runtime");
    }
    tauri_utils::build::link_apple_library("VoyagerVpn", package);
}
