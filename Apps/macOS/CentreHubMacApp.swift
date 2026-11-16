import SwiftUI

@main struct CentreHubMacApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var companion = Companion.shared
    var body: some Scene {
        WindowGroup("CentreHub", id: "main") {
            Group {
                if companion.hub.connected { HubView().environmentObject(companion.hub) }
                else { MacSettingsView().environmentObject(companion.hub) }
            }
            .environmentObject(companion)
            .frame(minWidth: 780, minHeight: 550)
            .task { await companion.start() }
        }.defaultSize(width: 1060, height: 740)
        MenuBarExtra("CentreHub", systemImage: "bubble.left.and.bubble.right") {
            MenuContent().environmentObject(companion).environmentObject(companion.hub)
        }
    }
}

struct MenuContent: View {
    @EnvironmentObject var companion: Companion
    @EnvironmentObject var hub: HubStore
    @Environment(\.openWindow) var openWindow
    var body: some View {
        Text(hub.online ? "Connected to Mac bridge" : companion.state)
        Button("Open CentreHub") { openWindow(id: "main"); NSApp.activate(ignoringOtherApps: true) }
        Button("Start / reconnect bridge") { Task { await companion.start() } }
        Divider()
        Text("Quitting leaves Mac work running.")
        Button("Quit CentreHub") { NSApp.terminate(nil) }.keyboardShortcut("q")
    }
}
