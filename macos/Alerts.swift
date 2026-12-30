import AppKit
import UserNotifications

// A running service can predate this helper. Its two-field messages don't
// carry a sound flag, so consult only the saved notification preference.
private struct Preferences: Decodable {
    struct Layout: Decodable { let alertSound: Bool? }
    let layout: Layout

    static func sound(focus: String) -> Bool {
        let file = URL(fileURLWithPath: focus).deletingLastPathComponent().appendingPathComponent("state.json")
        return (try? JSONDecoder().decode(Self.self, from: Data(contentsOf: file)).layout.alertSound) ?? true
    }
}

final class Alerts: NSObject, UNUserNotificationCenterDelegate {
    func send(id: String, body: String, sound: Bool, completion: ((Error?) -> Void)? = nil) {
        let message = UNMutableNotificationContent()
        message.title = "Hermes ADE"
        message.body = body
        message.sound = sound ? .default : nil
        let request = UNNotificationRequest(identifier: id, content: message, trigger: nil)
        UNUserNotificationCenter.current().add(request, withCompletionHandler: completion)
    }

    func test(sound: Bool, spanish: Bool) {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.getNotificationSettings { settings in
            switch settings.authorizationStatus {
            case .authorized, .provisional:
                let body = spanish ? "Notificación de prueba" : "Test notification"
                self.send(id: "ade-test", body: body, sound: sound) { error in
                    print(error == nil ? "sent" : "failed")
                    exit(0)
                }
            case .denied: print("denied"); exit(0)
            case .notDetermined: print("undetermined"); exit(0)
            default: print("failed"); exit(0)
            }
        }
    }

    // Query the same bundle identity that delivers the notifications.
    func permission(request: Bool) {
        let center = UNUserNotificationCenter.current()
        func report() {
            center.getNotificationSettings { settings in
                switch settings.authorizationStatus {
                case .authorized:
                    print(settings.alertSetting == .enabled ? "allowed" : "quiet")
                case .provisional: print("quiet")
                case .denied: print("denied")
                case .notDetermined: print("undetermined")
                default: print("unavailable")
                }
                exit(0)
            }
        }
        if request {
            center.requestAuthorization(options: [.alert, .sound]) { _, error in
                if error != nil { exit(1) }
                report()
            }
        } else {
            report()
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                willPresent notification: UNNotification,
                                withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
        done(notification.request.content.sound == nil ? [.banner, .list] : [.banner, .list, .sound])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                didReceive response: UNNotificationResponse,
                                withCompletionHandler done: @escaping () -> Void) {
        defer { done() }
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              CommandLine.arguments.count == 3 else { return }
        let chat = response.notification.request.identifier
        guard chat != "ade-test" else { return }
        do {
            try chat.write(toFile: CommandLine.arguments[1], atomically: true, encoding: .utf8)
            DispatchQueue.main.async {
                NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: CommandLine.arguments[2]),
                                                   configuration: .init(), completionHandler: nil)
            }
        } catch {
            NSLog("Could not route the notification")
        }
    }

    func listen() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        DispatchQueue.global().async {
            while let line = readLine() {
                let parts = line.split(separator: "\t", maxSplits: 2).map(String.init)
                guard parts.count >= 2, CommandLine.arguments.count == 3 else { continue }
                let sound = parts.count == 3 ? parts[2] == "true" : Preferences.sound(focus: CommandLine.arguments[1])
                center.requestAuthorization(options: [.alert, .sound]) { allowed, _ in
                    guard allowed else { return }
                    self.send(id: parts[0], body: parts[1], sound: sound)
                }
            }
            DispatchQueue.main.async { NSApplication.shared.terminate(nil) }
        }
    }
}

let application = NSApplication.shared
let alerts = Alerts()
switch CommandLine.arguments.dropFirst().first {
case "--status": alerts.permission(request: false)
case "--request": alerts.permission(request: true)
case "--test":
    guard CommandLine.arguments.count == 4 else { exit(1) }
    alerts.test(sound: CommandLine.arguments[2] == "sound", spanish: CommandLine.arguments[3] == "es")
default: alerts.listen()
}
application.run()
