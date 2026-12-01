import ActivityKit
import SwiftUI
import UIKit
import WidgetKit

@main
struct VoyagerActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: VoyagerActivityAttributes.self) { _ in
            lockScreenContent
                .activityBackgroundTint(lockScreenTint)
                .activitySystemActionForegroundColor(lockScreenForeground)
                .widgetURL(VoyagerActivityAttributes.groupsURL)
        } dynamicIsland: { _ in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    horizonIcon
                }
                DynamicIslandExpandedRegion(.bottom) {
                    Text("Open Voyager now")
                }
            } compactLeading: {
                horizonIcon
            } compactTrailing: {
                EmptyView()
            } minimal: {
                horizonIcon
            }
            .widgetURL(VoyagerActivityAttributes.groupsURL)
        }
    }

    private var lockScreenTint: Color {
        if #available(iOS 26.0, *) {
            return .clear
        }
        return .white.opacity(0.48)
    }

    private var lockScreenForeground: Color {
        if #available(iOS 26.0, *) {
            return .primary
        }
        return .black
    }

    private var lockScreenSubtitle: Color {
        if #available(iOS 26.0, *) {
            return .secondary
        }
        return .black
    }

    private var lockScreenContent: some View {
        HStack(spacing: 12) {
            statusBarArtwork(size: 28)
                .foregroundStyle(lockScreenForeground)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text("Voyager").font(.headline).foregroundStyle(lockScreenForeground)
                Text("Open Voyager now").font(.subheadline).foregroundStyle(lockScreenSubtitle)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func statusBarArtwork(size: CGFloat) -> some View {
        let image = Bundle.main.url(forResource: "statusbar_36", withExtension: "png")
            .flatMap { UIImage(contentsOfFile: $0.path) }
            .map { Image(uiImage: $0) } ?? Image(systemName: "terminal")
        return image
            .renderingMode(.template)
            .resizable()
            .scaledToFit()
            .frame(width: size, height: size)
    }

    private var horizonIcon: some View {
        statusBarArtwork(size: 18)
            .foregroundStyle(.white)
            .accessibilityLabel("Open Voyager now")
    }
}
