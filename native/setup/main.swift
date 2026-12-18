import AppKit
import CryptoKit
import Darwin
import Foundation

let fm = FileManager.default
let args = Array(CommandLine.arguments.dropFirst())
let command = args.first ?? "inspect"
let kit = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
  .resolvingSymlinksInPath()
let identity = "io.streamdex.plugin"
let pluginName = identity + ".sdPlugin"
let archiveName = identity + ".streamDeckPlugin"
let helpers = ["codex-ui-control", "travel-ui-control", "voice-control", "sidebar-approvals"]

struct Failure: Error, CustomStringConvertible {
  let description: String
  init(_ message: String) { description = message }
}

// lstat also catches dangling links. Never follow a redirected backup, profile or kit member.
func item(_ url: URL, directory: Bool? = nil) throws -> stat? {
  var info = stat()
  guard lstat(url.path, &info) == 0 else {
    if errno == ENOENT { return nil }
    throw Failure("Cannot inspect a required file.")
  }
  let kind = info.st_mode & S_IFMT
  guard info.st_uid == geteuid(), kind == S_IFDIR || (kind == S_IFREG && info.st_nlink == 1),
    directory == nil || directory == (kind == S_IFDIR)
  else {
    throw Failure("Expected an owned, unlinked file or directory.")
  }
  return info
}

func json(_ url: URL) throws -> [String: Any] {
  guard try item(url, directory: false) != nil,
    let result = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
  else { throw Failure("Invalid or missing JSON.") }
  return result
}

func privateFolder(_ url: URL) throws {
  if try item(url, directory: true) == nil {
    try fm.createDirectory(
      at: url, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
  }
  try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: url.path)
}

func save(_ value: [String: Any], _ url: URL) throws {
  _ = try item(url, directory: false)
  try JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys])
    .write(to: url, options: .atomic)
  try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
}

func hash(_ url: URL) throws -> String {
  guard try item(url, directory: false) != nil else { throw Failure("Missing file.") }
  let file = try FileHandle(forReadingFrom: url)
  defer { try? file.close() }
  var digest = SHA256()
  while let chunk = try file.read(upToCount: 128 * 1024), !chunk.isEmpty {
    digest.update(data: chunk)
  }
  return digest.finalize().map { String(format: "%02x", $0) }.joined()
}

// A directory digest covers all names, file types, executable flags, and contents.
// Keep the backup private without dropping the executable bit on native helpers.
func fingerprint(_ url: URL, makePrivate: Bool = false) throws -> String {
  guard let info = try item(url) else { throw Failure("Missing backup item.") }
  let folder = info.st_mode & S_IFMT == S_IFDIR
  let executable = info.st_mode & 0o111 != 0
  if makePrivate {
    try fm.setAttributes(
      [.posixPermissions: folder || executable ? 0o700 : 0o600], ofItemAtPath: url.path)
  }
  if !folder { return (executable ? "x:" : "f:") + (try hash(url)) }
  let entries = try fm.contentsOfDirectory(atPath: url.path).sorted().map { name in
    [name, try fingerprint(url.appendingPathComponent(name), makePrivate: makePrivate)]
  }
  return "d:"
    + Data(SHA256.hash(data: try JSONSerialization.data(withJSONObject: entries)))
    .base64EncodedString()
}

func checkedCopy(_ from: URL, _ to: URL) throws {
  let before = try fingerprint(from)
  try fm.copyItem(at: from, to: to)
  guard try fingerprint(to, makePrivate: true) == before else {
    throw Failure("Backup copy failed verification.")
  }
}

func validLight(_ text: String) -> Bool {
  let parts = text.components(separatedBy: ".")
  let ip = parts.compactMap { UInt8($0) }
  if parts.count == 4, ip.count == 4 {
    guard ip.map({ String($0) }) == parts else { return false }
    return ip[0] == 10 || (ip[0] == 172 && (16...31).contains(ip[1]))
      || (ip[0] == 192 && ip[1] == 168) || (ip[0] == 169 && ip[1] == 254)
  }
  guard text.utf8.count <= 253, let last = parts.last, !last.allSatisfy(\.isNumber),
    last.range(of: #"\A0[xX][a-fA-F0-9]*\z"#, options: .regularExpression) == nil
  else { return false }
  return parts.allSatisfy {
    $0.range(of: #"\A[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\z"#, options: .regularExpression)
      != nil
  }
}

// Inventory membership is independent of the hashes supplied with the kit.
let pluginFiles =
  [
    "LICENSE.txt", "THIRD_PARTY_LICENSES.txt", "manifest.json", "bin/font-metrics.json",
    "bin/history-worker.mjs", "bin/icons.json", "bin/plugin.js", "imgs/actions/agent.svg", "imgs/actions/command.svg",
    "imgs/category.svg", "imgs/plugin.png", "imgs/plugin.svg", "imgs/plugin@2x.png",
    "layouts/command.json", "scripts/codex-control.applescript", "scripts/ptt-guard.mjs",
    "streamdex-mobile.streamDeckProfile", "streamdex-plus.streamDeckProfile",
  ] + helpers.map { "bin/" + $0 }

func checkedFile(_ root: URL, _ relative: String) throws -> URL {
  var base = root
  for part in relative.components(separatedBy: "/").dropLast() {
    base = base.appendingPathComponent(part)
    _ = try item(base, directory: true)
  }
  return root.appendingPathComponent(relative)
}

func payload() throws -> [String: String] {
  let inventory = try json(kit.appendingPathComponent("payload.json"))
  let names = Set(pluginFiles.map { pluginName + "/" + $0 } + [archiveName, "streamdex-setup"])
  guard let hashes = inventory["files"] as? [String: String], Set(hashes.keys) == names
  else { throw Failure("Incomplete or unexpected payload inventory.") }
  for (relative, expected) in hashes {
    guard try hash(checkedFile(kit, relative)) == expected else {
      throw Failure("Kit integrity check failed")
    }
  }
  try checkTree(kit.appendingPathComponent(pluginName))
  return hashes
}

func checkTree(_ dir: URL, installed: Bool = false, prefix: String = "") throws {
  for name in try fm.contentsOfDirectory(atPath: dir.path) {
    let url = dir.appendingPathComponent(name)
    guard let info = try item(url) else { throw Failure("Plugin changed during validation.") }
    if info.st_mode & S_IFMT == S_IFDIR {
      // The SDK can create its own log folder after installation.
      if installed && prefix.isEmpty && name == "logs" { continue }
      try checkTree(url, installed: installed, prefix: prefix + name + "/")
    } else if !pluginFiles.contains(prefix + name) && !(installed && name == ".DS_Store") {
      throw Failure("Unexpected plugin file.")
    }
  }
}

func owned(_ folder: URL) throws -> Bool {
  guard try item(folder, directory: true) != nil else { return false }
  let manifest = folder.appendingPathComponent("manifest.json")
  guard try item(manifest, directory: false) != nil else { return false }
  return try json(manifest)["InstalledByPluginUUID"] as? String == identity
}

func profileName(_ name: String) -> Bool {
  name.hasSuffix(".sdProfile") && !name.contains("/") && !name.contains("\0")
    && !name.hasPrefix(".")
}

// Move without overwriting a new destination, or atomically exchange existing
// items. Both operations are reversible and never unlink the previous contents.
struct Change {
  let live: URL
  let staged: URL
  let was: String?
  let restore: Bool

  func apply(undo: Bool = false) throws {
    let source = restore != undo ? staged : live
    let dest = restore != undo ? live : staged
    let swap = was != nil && restore
    guard renamex_np(source.path, dest.path, UInt32(swap ? RENAME_SWAP : RENAME_EXCL)) == 0 else {
      throw Failure("Could not move a rollback item safely.")
    }
  }
}

do {
  var testRoot: URL?
  var lights: [String] = []
  var i = 1
  while i < args.count {
    let option = args[i]
    guard i + 1 < args.count else { throw Failure("Missing option value") }
    let value = args[i + 1]
    i += 2
    switch option {
    case "--test-root":
      let root = URL(fileURLWithPath: value).standardizedFileURL
      guard try item(root, directory: true) != nil,
        try item(root.appendingPathComponent(".streamdex-test-root"), directory: false) != nil
      else { throw Failure("Test root marker required") }
      testRoot = root
    case "--light":
      guard validLight(value) else {
        throw Failure("Use a light hostname or a private or link-local IPv4 address.")
      }
      lights.append(value)
    default: throw Failure("Unknown option")
    }
  }
  guard lights.count <= 2 else { throw Failure("At most two lights are supported") }

  let home = testRoot ?? fm.homeDirectoryForCurrentUser
  let library = home.appendingPathComponent("Library")
  let support = library.appendingPathComponent("Application Support")
  let state = support.appendingPathComponent("Streamdex")
  let backups = state.appendingPathComponent("backups")
  let recovery = state.appendingPathComponent("recovery")
  let deck = support.appendingPathComponent("com.elgato.StreamDeck")
  let plugins = deck.appendingPathComponent("Plugins")
  let installed = plugins.appendingPathComponent(pluginName)
  let profiles = deck.appendingPathComponent("ProfilesV3")
  let receipt = state.appendingPathComponent("install.json")
  let config = state.appendingPathComponent("config.json")
  for folder in [library, support, state, backups, recovery, deck, plugins, installed, profiles] {
    _ = try item(folder, directory: true)
  }
  let hadConfig = try item(config, directory: false) != nil
  let hadPlugin = try item(installed, directory: true) != nil
  let previous = try item(receipt, directory: false) == nil ? nil : try json(receipt)
  _ = umask(0o077)

  func ownedProfiles() throws -> [URL] {
    guard try item(profiles, directory: true) != nil else { return [] }
    return try fm.contentsOfDirectory(at: profiles, includingPropertiesForKeys: nil).filter {
      try profileName($0.lastPathComponent) && owned($0)
    }
  }

  func installedMatches(_ hashes: [String: String]) throws -> Bool {
    guard hadPlugin else { return false }
    for path in pluginFiles {
      let file = try checkedFile(installed, path)
      guard try item(file, directory: false) != nil,
        try hash(file) == hashes[pluginName + "/" + path]
      else { return false }
    }
    return true
  }

  func snapshot() throws {
    try privateFolder(state)
    try privateFolder(backups)
    let backup = backups.appendingPathComponent(UUID().uuidString.lowercased())
    try privateFolder(backup)
    if hadPlugin { try checkedCopy(installed, backup.appendingPathComponent(pluginName)) }
    if hadConfig { try checkedCopy(config, backup.appendingPathComponent("config.json")) }
    let owned = try ownedProfiles()
    let saved = backup.appendingPathComponent("profiles")
    if !owned.isEmpty { try privateFolder(saved) }
    for p in owned { try checkedCopy(p, saved.appendingPathComponent(p.lastPathComponent)) }
    try save(
      [
        "phase": "pending", "backup": backup.lastPathComponent,
        "backupHash": try fingerprint(backup),
        "hadPlugin": hadPlugin, "hadConfig": hadConfig, "profiles": owned.map(\.lastPathComponent),
      ], receipt)
  }

  func rollback() throws {
    guard let record = previous, let id = record["backup"] as? String, UUID(uuidString: id) != nil,
      let hadPlugin = record["hadPlugin"] as? Bool, let hadConfig = record["hadConfig"] as? Bool,
      let names = record["profiles"] as? [String], names.allSatisfy(profileName),
      let phase = record["phase"] as? String, ["pending", "verified"].contains(phase)
    else { throw Failure("Invalid or missing backup receipt.") }
    guard let digest = record["backupHash"] as? String else {
      throw Failure(
        "The old receipt lacks integrity hashes. Preserve the earlier backup for manual recovery.")
    }
    let baseline = record["installedProfiles"] as? [String: String] ?? [:]
    let allNames = Set(names).union(baseline.keys)
    guard allNames.allSatisfy(profileName),
      Set(allNames.map { $0.lowercased() }).count == allNames.count,
      Set(names).count == names.count,
      phase != "verified" || record["installedProfiles"] is [String: String]
    else { throw Failure("Invalid profile receipt.") }
    if testRoot == nil
      && !NSRunningApplication.runningApplications(withBundleIdentifier: "com.elgato.StreamDeck")
        .isEmpty
    {
      throw Failure("Quit Stream Deck before rollback, then run this command again.")
    }

    let backup = backups.appendingPathComponent(id)
    let saved = backup.appendingPathComponent("profiles")
    let expected =
      (hadPlugin ? [pluginName] : []) + (hadConfig ? ["config.json"] : [])
      + (names.isEmpty ? [] : ["profiles"])
    guard try fingerprint(backup) == digest,
      Set(try fm.contentsOfDirectory(atPath: backup.path)) == Set(expected),
      try names.isEmpty || Set(fm.contentsOfDirectory(atPath: saved.path)) == Set(names)
    else { throw Failure("Backup incomplete or changed. No files restored.") }
    for name in names {
      guard try owned(saved.appendingPathComponent(name)) else {
        throw Failure("Invalid backup profile.")
      }
    }

    try privateFolder(state)
    try privateFolder(recovery)
    let staged = recovery.appendingPathComponent(UUID().uuidString.lowercased())
    try checkedCopy(backup, staged)
    guard try fingerprint(staged) == digest else { throw Failure("Rollback staging failed.") }
    let stagedProfiles = staged.appendingPathComponent("profiles")
    if !allNames.isEmpty { try privateFolder(stagedProfiles) }
    var changes: [Change] = []
    var kept = 0

    func plan(_ live: URL, _ local: URL, restore: Bool, profile: Bool = false) throws {
      let current = try item(live) == nil ? nil : try fingerprint(live)
      let target = restore ? try fingerprint(local) : nil
      if current == target { return }
      if profile, let current, !(try owned(live)) || baseline[live.lastPathComponent] != current {
        kept += 1
        return
      }
      changes.append(Change(live: live, staged: local, was: current, restore: restore))
    }

    try plan(installed, staged.appendingPathComponent(pluginName), restore: hadPlugin)
    try plan(config, staged.appendingPathComponent("config.json"), restore: hadConfig)
    for name in allNames.sorted() {
      try plan(
        profiles.appendingPathComponent(name), stagedProfiles.appendingPathComponent(name),
        restore: names.contains(name), profile: true)
    }

    var applied: [Change] = []
    do {
      for change in changes {
        if let was = change.was {
          guard try fingerprint(change.live) == was else { throw Failure("Live files changed.") }
        }
        try fm.createDirectory(
          at: change.live.deletingLastPathComponent(), withIntermediateDirectories: true)
        try change.apply()
        applied.append(change)
      }
      try fm.removeItem(at: receipt)
    } catch {
      var recovered = true
      for change in applied.reversed() {
        do { try change.apply(undo: true) } catch { recovered = false }
      }
      if !recovered {
        throw Failure(
          "Rollback interrupted. Preserve backups and recovery folders for manual recovery.")
      }
      throw Failure("Rollback stopped. Current files preserved.")
    }
    if kept > 0 {
      print("Kept \(kept) changed profiles in place. Earlier copies remain in the backup.")
    }
    print(
      "Rollback complete. Displaced files are retained in Streamdex/recovery/\(staged.lastPathComponent). Restart Stream Deck."
    )
  }

  #if arch(arm64)
    let appleSilicon = true
  #else
    let appleSilicon = testRoot != nil
  #endif
  switch command {
  case "inspect":
    let info: [String: Any] = [
      "kitVerified": (try? payload()) != nil,
      "platform": ProcessInfo.processInfo.operatingSystemVersionString,
      "appleSilicon": appleSilicon,
      "streamDeckInstalled": testRoot != nil
        || fm.fileExists(atPath: "/Applications/Elgato Stream Deck.app"),
      "codexInstalled": testRoot != nil
        || NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.openai.codex") != nil,
      "streamdexInstalled": hadPlugin, "streamdexProfiles": try ownedProfiles().count,
      "lightingConfigured": ((try? json(config)["lights"] as? [String]) ?? []).count,
      "changesMade": false,
    ]
    print(
      String(
        data: try JSONSerialization.data(
          withJSONObject: info, options: [.prettyPrinted, .sortedKeys]), encoding: .utf8)!)
  case "install":
    let hashes = try payload()
    #if !arch(arm64)
      guard appleSilicon else { throw Failure("This candidate supports Apple Silicon only") }
    #endif
    if testRoot == nil {
      guard fm.fileExists(atPath: "/Applications/Elgato Stream Deck.app"),
        NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.openai.codex") != nil
      else { throw Failure("Install Stream Deck and Codex first") }
    }
    if try installedMatches(hashes) {
      guard lights.isEmpty else {
        throw Failure(
          "Already installed. Edit the Streamdex config lights list, then restart Stream Deck. Existing configuration was preserved."
        )
      }
      print("The same Streamdex build is installed. No profiles or settings changed.")
      break
    }
    if let previous, previous["phase"] as? String != "verified" {
      throw Failure(
        "An installation is pending. Complete it and run verify, or run rollback first.")
    }
    try snapshot()
    if !hadConfig || !lights.isEmpty {
      try save(["lights": lights], config)
    } else {
      try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: config.path)
    }
    if testRoot != nil {
      if hadPlugin { try fm.removeItem(at: installed) }
      try fm.createDirectory(at: plugins, withIntermediateDirectories: true)
      try fm.copyItem(at: kit.appendingPathComponent(pluginName), to: installed)
      print("Installed fixture payload in the marked test root.")
    } else {
      guard NSWorkspace.shared.open(kit.appendingPathComponent(archiveName)) else {
        throw Failure("Cannot open the Stream Deck installer.")
      }
      print(
        "The normal Stream Deck installer is open. Complete its prompts, then run ./streamdex-setup verify. Select the Streamdex profile on each device when ready. Your previous profiles remain available."
      )
    }
  case "verify":
    guard try installedMatches(payload()) else {
      throw Failure(
        "Installed files do not match this kit. Complete installation before verifying.")
    }
    try checkTree(installed, installed: true)
    for helper in helpers {
      let file = installed.appendingPathComponent("bin/" + helper)
      guard let info = try item(file, directory: false), info.st_mode & 0o7022 == 0,
        info.st_mode & 0o100 != 0, fm.isExecutableFile(atPath: file.path)
      else {
        throw Failure(
          "A native helper is not executable or has unsafe permissions. Start Stream Deck and verify again."
        )
      }
    }
    let owned = try ownedProfiles()
    if testRoot == nil {
      print(
        "Owned profiles found: \(owned.count). Confirm the appropriate profile appears for each connected supported device."
      )
    }
    // Never adopt edits or freshly added profiles on a later verification.
    if var record = previous, record["phase"] as? String == "pending" {
      var baseline: [String: String] = [:]
      for p in owned {
        let template =
          try json(p.appendingPathComponent("manifest.json"))["PreconfiguredName"] as? String
        if template == "streamdex-plus" || template == "streamdex-mobile" {
          baseline[p.lastPathComponent] = try fingerprint(p)
        }
      }
      record["installedProfiles"] = baseline
      record["phase"] = "verified"
      try privateFolder(state)
      try save(record, receipt)
    }
    print(
      "Installed payload hashes and helper permissions match. Device behavior and macOS Accessibility approval still require the documented acceptance checks."
    )
  case "rollback":
    try rollback()
  default:
    throw Failure(
      "Usage: ./streamdex-setup inspect | install [--light HOST] [--light HOST] | verify | rollback"
    )
  }
} catch let failure as Failure {
  fputs("Streamdex: \(failure)\n", stderr)
  exit(1)
} catch {
  fputs(
    "Streamdex: File operation failed. Preserve the current setup, backup, and recovery files.\n",
    stderr)
  exit(1)
}
