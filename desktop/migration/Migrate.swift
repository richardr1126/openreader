import AppKit
import Darwin
import Security

// Only the legacy update ZIP contains this launcher. It does not touch the
// library; the replacement uses Desktop's existing userData path.
let legacyID = "dev.richardr.openreader"
let desktopID = "dev.richardr.openreader.desktop"
let readyEnvironmentKey = "OPENREADER_MIGRATION_READY_FILE"

struct MigrationError: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription = text }
}

func run(_ binary: String, _ args: [String]) throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: binary)
    process.arguments = args
    try process.run()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else {
        throw MigrationError("Could not prepare the update.")
    }
}

func signingTeam(_ url: URL) throws -> String {
    var code: SecStaticCode?
    var info: CFDictionary?
    guard SecStaticCodeCreateWithPath(url as CFURL, [], &code) == errSecSuccess,
          let code,
          SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
          let team = (info as? [String: Any])?[kSecCodeInfoTeamIdentifier as String] as? String,
          team.count == 10, team.allSatisfy({ "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".contains($0) })
    else { throw MigrationError("Could not identify the OpenReader signing team.") }
    return team
}

func verify(_ url: URL, team: String) throws {
    let requirementText = [
        "anchor apple generic",
        "identifier \"\(legacyID)\"",
        "certificate leaf[field.1.2.840.113635.100.6.1.13] exists",
        "certificate leaf[subject.OU] = \"\(team)\"",
    ].joined(separator: " and ")
    var code: SecStaticCode?
    var requirement: SecRequirement?
    let validateFlags = SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckNestedCode | kSecCSCheckAllArchitectures)
    guard Bundle(url: url)?.bundleIdentifier == desktopID,
          SecStaticCodeCreateWithPath(url as CFURL, [], &code) == errSecSuccess,
          SecRequirementCreateWithString(requirementText as CFString, [], &requirement) == errSecSuccess,
          let code, let requirement,
          SecStaticCodeCheckValidity(code, validateFlags, requirement) == errSecSuccess
    else { throw MigrationError("The replacement’s signature or app identity did not match OpenReader.") }
}

func swap(_ first: URL, _ second: URL) throws {
    guard renameatx_np(AT_FDCWD, first.path, AT_FDCWD, second.path, UInt32(RENAME_SWAP)) == 0 else {
        throw MigrationError("macOS could not replace OpenReader in this folder.")
    }
}

func wait(_ seconds: TimeInterval, until condition: () -> Bool) -> Bool {
    let deadline = Date(timeIntervalSinceNow: seconds)
    while !condition() && Date() < deadline {
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.1))
    }
    return condition()
}

func migrate() throws {
    let app = Bundle.main.bundleURL.resolvingSymlinksInPath()
    let fm = FileManager.default
    let archive = app.appendingPathComponent("Contents/Resources/MigratedDesktop.zip")
    guard Bundle.main.bundleIdentifier == legacyID, fm.fileExists(atPath: archive.path),
          let launcher = Bundle.main.executableURL
    else { throw MigrationError("OpenReader could not find the migration package.") }

    // Serialize launches without adding a persistent lock file beside the app.
    let launchLock = open(launcher.path, O_RDONLY | O_NOFOLLOW)
    guard launchLock >= 0 else { throw MigrationError("Could not lock OpenReader for the update.") }
    defer { close(launchLock) }
    if flock(launchLock, LOCK_EX | LOCK_NB) != 0 {
        if errno == EWOULDBLOCK { return }
        throw MigrationError("Could not lock OpenReader for the update.")
    }

    let staging = app.deletingLastPathComponent().appendingPathComponent(".openreader-migration-\(UUID().uuidString)")
    try fm.createDirectory(at: staging, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    var preserveStaging = false
    defer { if !preserveStaging { try? fm.removeItem(at: staging) } }

    let payloadDir = staging.appendingPathComponent("payload")
    try fm.createDirectory(at: payloadDir, withIntermediateDirectories: false)
    try run("/usr/bin/ditto", ["-x", "-k", archive.path, payloadDir.path])
    let candidate = payloadDir.appendingPathComponent("OpenReader Desktop.app")
    try verify(candidate, team: signingTeam(app))

    let marker = staging.appendingPathComponent("ready")
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.createsNewApplicationInstance = true
    configuration.environment = ProcessInfo.processInfo.environment.merging([readyEnvironmentKey: marker.path]) { _, new in new }
    try swap(app, candidate)
    var result: Result<NSRunningApplication, Error>?
    NSWorkspace.shared.openApplication(at: app, configuration: configuration) { running, error in
        DispatchQueue.main.async {
            if let running { result = .success(running) }
            else { result = .failure(error ?? MigrationError("The updated app did not open.")) }
        }
    }

    if !wait(25, until: { result != nil }) {
        // The launch might finish later; do not replace an app that may be starting.
        preserveStaging = true
        throw MigrationError("OpenReader did not confirm its launch. The recovery copy is at \(staging.path).")
    }
    guard case let .success(running)? = result else {
        do { try swap(app, candidate) } catch { preserveStaging = true; throw error }
        throw MigrationError("The updated app did not open. The migration app was restored; open it to retry.")
    }
    if wait(150, until: { fm.fileExists(atPath: marker.path) || running.isTerminated }),
       fm.fileExists(atPath: marker.path) { return }

    guard running.isTerminated else {
        // The shell may still be loading even after the runtime starts. A
        // timeout alone is not a safe reason to kill it or replace its bundle.
        preserveStaging = true
        NSLog("OpenReader is still starting; the migration recovery copy is at %@", staging.path)
        return
    }
    do { try swap(app, candidate) } catch { preserveStaging = true; throw error }
    throw MigrationError("The updated app did not finish starting. The migration app was restored; open it to retry.")
}

do { try migrate() }
catch {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    app.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    alert.alertStyle = .warning
    alert.messageText = "OpenReader couldn’t finish updating"
    alert.informativeText = error.localizedDescription
    alert.runModal()
    exit(1)
}
