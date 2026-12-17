import AppKit
import Foundation

func requestCodexForeground(_ app: NSRunningApplication) -> Bool {
    guard let url = app.bundleURL else { return false }
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = true
    // A background helper's activate() request can leave the app behind other
    // windows. Use the normal application-opening path for this running app.
    NSWorkspace.shared.openApplication(at: url, configuration: configuration)
    return true
}

// Shared by both production helpers. The injected effects also let native
// fixtures reproduce activation races without accessing a running app.
func navigateToFocusedTask(
    threadId: String,
    isFrontmost: () -> Bool,
    activate: () -> Bool,
    focusedWindowAvailable: () -> Bool,
    captureCursor: () -> DesktopLogCursor,
    openTarget: () -> Bool,
    observe: (DesktopLogCursor) -> DesktopWitness?,
    confirm: (DesktopWitness) -> Bool,
    now: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
    pause: () -> Void = { RunLoop.current.run(until: Date().addingTimeInterval(0.04)) }
) throws -> DesktopWitness {
    func wait<T>(_ timeout: TimeInterval, _ read: () -> T?) -> T? {
        let deadline = now() + timeout
        repeat {
            if let value = read() { return value }
            pause()
        } while now() < deadline
        return nil
    }
    func requestedWitness(_ cursor: DesktopLogCursor) -> DesktopWitness? {
        guard let witness = observe(cursor),
              witness.conversationId == threadId,
              !witness.rendererWindowId.isEmpty
        else { return nil }
        return witness
    }

    // Capture before activation: bringing forward an already-open task may
    // produce its only fresh focus event. Reopening it need not emit another.
    let cursor = captureCursor()
    if !isFrontmost() && !activate() {
        throw ControlError.failed("Could not bring Codex to the foreground.", "NO_FOCUS")
    }
    guard wait(1.0, {
        isFrontmost() && focusedWindowAvailable() ? true : nil
    }) != nil else {
        throw ControlError.failed("Codex did not expose a focused foreground window.", "NO_FOCUS")
    }
    if let current = requestedWitness(cursor), confirm(current) {
        return current
    }

    guard openTarget() else {
        throw ControlError.failed("Could not open the target Codex task.", "NO_FOCUS")
    }
    guard let witness = wait(3.0, { requestedWitness(cursor) }) else {
        throw ControlError.failed("Codex emitted no fresh focused task/window witness after navigation.", "NO_FOCUS")
    }
    // AX focus can settle just after the log event. Retry only confirmation
    // of this captured witness; never replace it with a later task/window.
    guard wait(0.6, { confirm(witness) ? true : nil }) != nil else {
        throw ControlError.failed("The exact focused Codex task/window could not be confirmed.", "TARGET_MISMATCH")
    }
    return witness
}

// Ask the OS to activate the target app and deliver the URL in ONE request.
// Acceptance is not focused-chat proof and cannot authorize acknowledgements.
enum TaskLinkDispatchResult: String {
    case accepted, invalid, rejected, timedOut = "dispatch-timeout"
}
func dispatchTaskLink(
    threadId: String,
    open: (URL, @escaping (Bool) -> Void) -> Void,
    now: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
    pause: () -> Void = { RunLoop.current.run(until: Date().addingTimeInterval(0.02)) }
) -> TaskLinkDispatchResult {
    guard UUID(uuidString: threadId) != nil,
          let url = URL(string: "codex://threads/\(threadId)") else { return .invalid }
    let lock = NSLock()
    var accepted: Bool?
    func response() -> Bool? {
        lock.lock(); defer { lock.unlock() }
        return accepted
    }
    open(url) { value in
        lock.lock(); accepted = value; lock.unlock()
    }
    let deadline = now() + 2.5
    while response() == nil && now() < deadline { pause() }
    guard let accepted = response() else { return .timedOut }
    return accepted ? .accepted : .rejected
}

// Never hand a conversation identifier to the system's default URL handler.
func openTaskInCodex(threadId: String, app: NSRunningApplication) -> TaskLinkDispatchResult {
    guard app.bundleIdentifier == "com.openai.codex", !app.isTerminated,
          let location = app.bundleURL else { return .rejected }
    return dispatchTaskLink(threadId: threadId) { url, complete in
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        NSWorkspace.shared.open([url], withApplicationAt: location, configuration: config) { opened, error in
            complete(error == nil && opened?.processIdentifier == app.processIdentifier)
        }
    }
}
