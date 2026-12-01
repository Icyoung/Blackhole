// swift-tools-version:5.5
import PackageDescription

let package = Package(
    name: "VoyagerVpn",
    platforms: [.iOS(.v13)],
    products: [.library(name: "VoyagerVpn", type: .static, targets: ["VoyagerVpn"])],
    dependencies: [.package(name: "Tauri", path: "../tauri-api")],
    targets: [.target(
        name: "VoyagerVpn",
        dependencies: [.byName(name: "Tauri")],
        path: "Sources"
    )]
)
