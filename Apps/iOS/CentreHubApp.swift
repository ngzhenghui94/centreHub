import SwiftUI

@main struct CentreHubApp: App {
    @StateObject private var hub = HubStore()
    @Environment(\.scenePhase) private var phase
    var body: some Scene {
        WindowGroup {
            Group { if hub.connected { HubView() } else { PhonePairingView() } }
                .environmentObject(hub)
                .task { hub.restorePhone(); hub.startPolling() }
                .onChange(of: hub.connected) { _, connected in if connected { hub.startPolling() } }
                .onChange(of: phase) { _, value in if value == .active { hub.startPolling() } else { hub.stopPolling() } }
        }
    }
}
