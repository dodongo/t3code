import AppKit
import CoreGraphics

let workspace = NSWorkspace.shared
let chromeID = "com.google.Chrome"
let inputTypes: [CGEventType] = [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown, .scrollWheel]

func inputCounters() -> [UInt32] {
    inputTypes.map { CGEventSource.counterForEventType(.combinedSessionState, eventType: $0) }
}

func isT3(_ app: NSRunningApplication) -> Bool {
    guard let id = app.bundleIdentifier else { return false }
    return id == "com.t3tools.t3code" || id.hasPrefix("com.t3tools.t3code.dev.") || id == "com.t3tools.t3code.dev"
}

struct GuardWindow {
    let app: NSRunningApplication
    let deadline: TimeInterval
    let counters = inputCounters()
    let hiddenChrome: [NSRunningApplication]

    var valid: Bool {
        ProcessInfo.processInfo.systemUptime < deadline && counters == inputCounters()
    }
}

var operation: GuardWindow?
var popup: GuardWindow?
var hidden: GuardWindow?
var previous = workspace.frontmostApplication
var recentLoss: (app: NSRunningApplication, chrome: NSRunningApplication, time: TimeInterval, counters: [UInt32])?

func arm(_ app: NSRunningApplication, for duration: TimeInterval) -> GuardWindow {
    GuardWindow(app: app, deadline: ProcessInfo.processInfo.systemUptime + duration,
                hiddenChrome: NSRunningApplication.runningApplications(withBundleIdentifier: chromeID).filter(\.isHidden))
}

func restoreHiddenChrome(_ guardWindow: GuardWindow) {
    guard guardWindow.valid, workspace.frontmostApplication == guardWindow.app else { return }
    for chrome in guardWindow.hiddenChrome where !chrome.isTerminated && !chrome.isHidden {
        hidden = nil
        chrome.hide()
    }
}

_ = workspace.notificationCenter.addObserver(forName: NSWorkspace.didUnhideApplicationNotification,
                                               object: nil, queue: .main) { note in
    guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
          app.bundleIdentifier == chromeID, let window = hidden else { return }
    restoreHiddenChrome(window)
}

_ = workspace.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification,
                                               object: nil, queue: .main) { note in
    guard let active = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
    defer { previous = active }
    let now = ProcessInfo.processInfo.systemUptime
    recentLoss = nil
    if active.bundleIdentifier == chromeID, let previous, isT3(previous),
       inputTypes.allSatisfy({ CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: $0) > 0.25 }) {
        recentLoss = (previous, active, now, inputCounters())
    }
    for window in [operation, popup].compactMap({ $0 }) {
        guard window.valid, active == workspace.frontmostApplication else { continue }
        if active == window.app {
            restoreHiddenChrome(window)
        } else if active.bundleIdentifier == chromeID {
            if window.app.activate(options: []) {
                recentLoss = nil
            }
            return
        }
    }
    if active != hidden?.app { hidden = nil }
    if active != operation?.app { operation = nil }
    if active != popup?.app { popup = nil }
}

DispatchQueue.global(qos: .userInitiated).async {
    while let command = readLine() {
        DispatchQueue.main.async {
            let front = workspace.frontmostApplication
            switch command {
            case "begin":
                operation = front.flatMap { isT3($0) ? arm($0, for: 1.8) : nil }
                hidden = front.flatMap { isT3($0) ? arm($0, for: 5) : nil }
                print("ready")
                fflush(stdout)
            case "end":
                if let window = hidden { restoreHiddenChrome(window) }
                operation = nil
            case "popup":
                popup = nil
                if let front, isT3(front) {
                    popup = arm(front, for: 0.4)
                } else if let loss = recentLoss, front == loss.chrome,
                          ProcessInfo.processInfo.systemUptime - loss.time < 0.25,
                          loss.counters == inputCounters() {
                    recentLoss = nil
                    _ = loss.app.activate(options: [])
                }
            default:
                break
            }
        }
    }
    DispatchQueue.main.async { exit(0) }
}
RunLoop.main.run()
