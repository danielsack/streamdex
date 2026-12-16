import AppKit
import ApplicationServices
import CryptoKit
import SQLite3

// Read only explicit sidebar badges. A row is evidence for display, never
// authorization to act. No titles, task text, or account details leave here.
private func unlocked() -> Bool {
  guard let state = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
  return state["CGSSessionScreenIsLocked"] as? Bool != true
    && state["kCGSessionOnConsoleKey"] as? Bool == true
}

private func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else {
    return nil
  }
  return value
}
private func element(_ node: AXUIElement, _ key: String) -> AXUIElement? {
  guard let result = attribute(node, key), CFGetTypeID(result) == AXUIElementGetTypeID() else {
    return nil
  }
  return (result as! AXUIElement)
}
private func owned(_ node: AXUIElement, _ pid: pid_t) -> Bool {
  var actual: pid_t = -1
  return AXUIElementGetPid(node, &actual) == .success && actual == pid
}
private func appWindows(_ root: AXUIElement, pid: pid_t) -> [AXUIElement] {
  var result = [AXUIElement]()
  for key in ["AXWindows", "AXChildren", "AXMainWindow"] {
    let windows =
      key == "AXMainWindow"
      ? [element(root, key)].compactMap { $0 } : (attribute(root, key) as? [AXUIElement] ?? [])
    for window in windows.prefix(32) where owned(window, pid) && !CFEqual(window, root) {
      if string(window, "AXRole") == "AXWindow" && !result.contains(where: { CFEqual($0, window) })
      {
        result.append(window)
      }
    }
  }
  return result
}

private let badge = "Needs approval"
private func titleForBadge(_ row: String, _ button: String, _ value: String) -> String? {
  guard value == badge, !row.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
    row.utf8.count <= 512, row.utf8.elementsEqual(button.utf8),
    !row.contains("\0"), !row.hasSuffix("…"), !row.hasSuffix("...")
  else { return nil }
  return row
}
private func string(_ e: AXUIElement, _ key: String) -> String {
  attribute(e, key) as? String ?? ""
}
private func children(_ e: AXUIElement) -> [AXUIElement] {
  attribute(e, "AXChildren") as? [AXUIElement] ?? []
}
private func badgeTitle(_ label: AXUIElement, pid: pid_t) -> String? {
  guard string(label, "AXValue") == badge,
    let row = element(label, "AXParent"), owned(row, pid),
    string(row, "AXSubrole") == "AXApplicationGroup"
  else { return nil }
  let items = children(row)
  guard let i = items.firstIndex(where: { CFEqual($0, label) }), i > 0,
    string(items[i - 1], "AXRole") == "AXButton", owned(items[i - 1], pid)
  else { return nil }
  return titleForBadge(
    string(row, "AXTitle"), string(items[i - 1], "AXTitle"), string(label, "AXValue"))
}

// Stay in the desktop app shell. Never search chat messages or embedded pages.
private func titles(_ window: AXUIElement, pid: pid_t, deadline: TimeInterval) -> Set<String>? {
  var stack = [(window, 0, false, false)]
  var count = 0
  var result = Set<String>()
  while let (node, depth, document, sidebar) = stack.popLast() {
    count += 1
    guard count <= 3000, ProcessInfo.processInfo.systemUptime < deadline else { return nil }
    guard depth <= 50 else { continue }
    let role = string(node, "AXRole")
    if sidebar && role == "AXStaticText" {
      if let title = badgeTitle(node, pid: pid) { result.insert(title) }
      guard result.count <= 24 else { return nil }
      continue
    }
    guard
      ["AXWindow", "AXGroup", "AXSplitGroup", "AXScrollArea", "AXWebArea", "AXList", "AXUnknown"]
        .contains(role)
    else { continue }
    if role == "AXWebArea" && document { continue }
    if !sidebar && (depth > 20 || string(node, "AXSubrole") == "AXLandmarkMain") { continue }
    let inside =
      sidebar
      || (document && role == "AXGroup" && string(node, "AXDOMIdentifier") == "app-shell-sidebar")
    if inside && !sidebar { stack.removeAll(keepingCapacity: true) }
    let nodes = children(node)
    guard nodes.count <= 512 else { return nil }
    for child in nodes.reversed() {
      stack.append((child, depth + 1, document || role == "AXWebArea", inside))
    }
  }
  return result
}
private func readDB(_ url: URL, _ body: (OpaquePointer) -> Void) {
  var handle: OpaquePointer?
  defer { if let db = handle { sqlite3_close(db) } }
  guard
    sqlite3_open_v2(url.path, &handle, SQLITE_OPEN_READONLY | SQLITE_OPEN_NOFOLLOW, nil)
      == SQLITE_OK,
    let db = handle,
    sqlite3_exec(db, "PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;", nil, nil, nil)
      == SQLITE_OK
  else { return }
  body(db)
}
private func text(_ statement: OpaquePointer, _ column: Int32) -> String? {
  guard sqlite3_column_type(statement, column) == SQLITE_TEXT,
    sqlite3_column_bytes(statement, column) <= 512,
    let p = sqlite3_column_text(statement, column)
  else { return nil }
  return String(
    bytes: UnsafeBufferPointer(start: p, count: Int(sqlite3_column_bytes(statement, column))),
    encoding: .utf8)
}
private func owner(_ db: OpaquePointer) -> String? {
  var stmt: OpaquePointer?
  let sql =
    "SELECT value FROM settings WHERE scope='global' AND key='electron-renderer-content-owner' LIMIT 2"
  guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { return nil }
  defer { sqlite3_finalize(stmt) }
  guard sqlite3_step(stmt) == SQLITE_ROW, let raw = text(stmt, 0),
    sqlite3_step(stmt) == SQLITE_DONE,
    let s = try? JSONDecoder().decode(String.self, from: Data(raw.utf8)), s.count == 64
  else { return nil }
  return s
}
private func digest(_ data: Data) -> String {
  SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}
private func matches(_ db: OpaquePointer, _ names: Set<String>, _ active: String) -> [[String:
  String]]
{
  guard !names.isEmpty, names.count <= 24 else { return [] }
  let bind = Array(repeating: "?", count: names.count).joined(separator: ",")
  let sql = """
    SELECT id, creator_user_id, creator_account_id, COALESCE(NULLIF(name,''),title)
    FROM threads WHERE archived=0 AND COALESCE(NULLIF(name,''),title) COLLATE BINARY IN (\(bind))
    LIMIT 49
    """
  var stmt: OpaquePointer?
  guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { return [] }
  defer { sqlite3_finalize(stmt) }
  for (i, name) in names.enumerated() {
    guard
      sqlite3_bind_text(
        stmt, Int32(i + 1), name, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        == SQLITE_OK
    else { return [] }
  }
  var seen = Set<String>()
  var resolved = [String: String]()
  var count = 0
  while true {
    let rc = sqlite3_step(stmt)
    if rc == SQLITE_DONE { break }
    count += 1
    guard rc == SQLITE_ROW, count < 49, let name = text(stmt, 3) else { return [] }
    guard seen.insert(name).inserted else {
      resolved[name] = nil
      continue
    }
    guard let id = text(stmt, 0), UUID(uuidString: id) != nil,
      let user = text(stmt, 1), !user.isEmpty, let account = text(stmt, 2), !account.isEmpty,
      let bytes = try? JSONSerialization.data(
        withJSONObject: [user, account], options: .withoutEscapingSlashes),
      digest(bytes) == active
    else { continue }
    resolved[name] = id
  }
  return resolved.map { ["id": $0.value, "nameHash": digest(Data($0.key.utf8))] }
}
private func observe() -> [[String: String]] {
  guard unlocked(), AXIsProcessTrusted() else { return [] }
  let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.openai.codex")
  guard apps.count == 1, let app = apps.first else { return [] }
  let pid = app.processIdentifier
  let root = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(root, 0.07)
  let deadline = ProcessInfo.processInfo.systemUptime + 0.55
  let windows = appWindows(root, pid: pid)
  guard !windows.isEmpty, windows.count <= 8 else { return [] }
  var found = Set<String>()
  for w in windows {
    guard let names = titles(w, pid: pid, deadline: deadline) else { return [] }
    found.formUnion(names)
  }
  guard !found.isEmpty, !app.isTerminated, unlocked() else { return [] }
  let home = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".codex")
  var result = [[String: String]]()
  readDB(home.appendingPathComponent(".codex-global-state.sqlite")) { global in
    guard let active = owner(global) else { return }
    readDB(home.appendingPathComponent("state_5.sqlite")) { db in
      let rows = matches(db, found, active)
      if owner(global) == active { result = rows }
    }
  }
  return result
}

#if STREAMDEX_TESTING
  private func selfTest() {
    precondition(titleForBadge("A", "A", "Needs approval") == "A")
    for args in [
      ("A", "B", badge), ("A", "A", "Working"), ("A", "A", ""), ("", "", badge),
      ("A…", "A…", badge),
    ] {
      precondition(titleForBadge(args.0, args.1, args.2) == nil)
    }
    var handle: OpaquePointer?
    precondition(sqlite3_open(":memory:", &handle) == SQLITE_OK)
    let db = handle!
    defer { sqlite3_close(db) }
    func sql(_ s: String) { precondition(sqlite3_exec(db, s, nil, nil, nil) == SQLITE_OK) }
    let identity = digest(Data("[\"u\",\"a\"]".utf8))
    let id = "11111111-1111-4111-8111-111111111111"
    let record = "'\(id)','u','a','A','old',0"
    sql(
      "CREATE TABLE threads(id,creator_user_id,creator_account_id,name,title,archived); INSERT INTO threads VALUES(\(record))"
    )
    let actual = matches(db, ["A"], identity)
    precondition(actual == [["id": id, "nameHash": digest(Data("A".utf8))]])
    precondition(matches(db, ["old", "a", "A partial"], identity).isEmpty)
    precondition(matches(db, ["A"], "other").isEmpty)
    sql("INSERT INTO threads VALUES(\(record))")
    precondition(matches(db, ["A"], identity).isEmpty)
    sql("UPDATE threads SET archived=1 WHERE rowid=2")
    precondition(matches(db, ["A"], identity) == actual)
    sql("DROP TABLE threads")
    precondition(matches(db, ["A"], identity).isEmpty)
    print(
      "PASS: explicit sidebar badge, unique full title, account binding, duplicates, archived tasks, schema mismatch"
    )
  }
  selfTest()
#else
  if CommandLine.arguments.dropFirst() == ["--read"] {
    let rows = observe()
    FileHandle.standardOutput.write(try JSONEncoder().encode(rows))
  } else {
    exit(2)
  }
#endif
