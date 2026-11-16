import Foundation
import UserNotifications

final class AttentionNotifications: NSObject, UNUserNotificationCenterDelegate {
    private static let delegate = AttentionNotifications()
    static func enable() async throws {
        let center = UNUserNotificationCenter.current()
        center.delegate = delegate
        guard try await center.requestAuthorization(options: [.alert]) else {
            throw HubError.message("Notifications are disabled. Enable CentreHub in system notification settings to receive alerts.")
        }
    }
    static func post(sessionID: String, status: String) async throws {
        let center = UNUserNotificationCenter.current()
        center.delegate = delegate
        let content = UNMutableNotificationContent()
        content.title = "CentreHub"
        content.body = status == "waiting" ? "A conversation needs your attention." : status == "finished" ? "A conversation has finished." : "A conversation needs checking."
        // Keep project names, commands and conversation contents off the lock screen.
        try await center.add(UNNotificationRequest(identifier: sessionID, content: content, trigger: nil))
    }
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner])
    }
}
