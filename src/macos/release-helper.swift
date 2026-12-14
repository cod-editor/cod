import AppKit
import Darwin
import Foundation

private let manager = FileManager.default
private let receiptName = "install-transaction.json"
private let bundleIdentifier = "dev.cod.desktop"

private struct UpdateError: LocalizedError {
    let message: String
    var errorDescription: String? { message }

    init(_ message: String) { self.message = message }
}

private func canonicalPath(_ path: String) -> String? {
    guard let resolved = realpath(path, nil) else { return nil }
    defer { free(resolved) }
    return String(cString: resolved)
}

private struct FileIdentity: Codable, Equatable {
    let device: Int32
    let inode: UInt64

    init(_ url: URL) throws {
        var info = stat()
        guard lstat(url.path, &info) == 0,
              info.st_mode & S_IFMT == S_IFDIR else {
            throw UpdateError("The update directory changed.")
        }
        device = info.st_dev
        inode = info.st_ino
    }
}

private struct InstallTransaction: Codable {
    let installedPath: String
    let stagingPath: String
    let version: String
    let previous: FileIdentity
    let candidate: FileIdentity

    var installed: URL { URL(fileURLWithPath: installedPath, isDirectory: true) }
    var staging: URL { URL(fileURLWithPath: stagingPath, isDirectory: true) }
    var stagedApp: URL { staging.appendingPathComponent("Cod.app", isDirectory: true) }

    func verify(installed expected: URL) throws {
        guard installed == expected,
              staging.deletingLastPathComponent() == installed.deletingLastPathComponent(),
              staging.lastPathComponent.hasPrefix(".cod-update-"),
              canonicalPath(staging.path) == staging.path else {
            throw UpdateError("The saved update does not belong to this installation.")
        }
        var info = stat()
        guard lstat(staging.path, &info) == 0,
              info.st_mode & S_IFMT == S_IFDIR,
              info.st_mode & 0o077 == 0,
              info.st_uid == getuid() else {
            throw UpdateError("The update staging directory is not private.")
        }
    }

    func exchange(from original: FileIdentity, to replacement: FileIdentity) throws {
        guard try FileIdentity(installed) == original,
              try FileIdentity(stagedApp) == replacement else {
            throw UpdateError("The installed app changed during the update.")
        }
        guard renamex_np(installed.path, stagedApp.path, UInt32(RENAME_SWAP)) == 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
    }

    func discardStaging(_ expected: FileIdentity) throws {
        guard try FileIdentity(stagedApp) == expected,
              try manager.contentsOfDirectory(atPath: staging.path) == ["Cod.app"] else {
            throw UpdateError("The update backup changed.")
        }
        try manager.removeItem(at: staging)
    }
}

private func run(_ program: String, _ arguments: [String], failure: String) throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: program)
    process.arguments = arguments
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    try process.run()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else {
        throw UpdateError(failure)
    }
}

private func temporarySibling(of bundle: URL) throws -> URL {
    var template = bundle.deletingLastPathComponent()
        .appendingPathComponent(".cod-update-XXXXXXXX").path.utf8CString
    return try template.withUnsafeMutableBufferPointer { buffer in
        guard let start = buffer.baseAddress, let directory = mkdtemp(start) else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
        return URL(fileURLWithPath: String(cString: directory), isDirectory: true)
    }
}

private func bundleVersion(_ bundle: URL) throws -> String {
    let contents = bundle.appendingPathComponent("Contents")
    let info = try PropertyListSerialization.propertyList(
        from: Data(contentsOf: contents.appendingPathComponent("Info.plist")),
        options: [], format: nil) as? [String: Any]
    let package = try JSONSerialization.jsonObject(
        with: Data(contentsOf: contents.appendingPathComponent("Resources/app/package.json")))
        as? [String: Any]
    guard info?["CFBundleIdentifier"] as? String == bundleIdentifier,
          info?["CFBundleExecutable"] as? String == "Cod",
          let version = package?["version"] as? String else {
        throw UpdateError("The disk image did not contain the expected Cod app.")
    }
    return version
}

private func hasQuarantine(_ url: URL) -> Bool {
    getxattr(url.path, "com.apple.quarantine", nil, 0, 0, XATTR_NOFOLLOW) > 0
}

private func runsInstalledExecutable(_ pid: pid_t, installed: URL) -> Bool {
    var buffer = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
    let length = buffer.withUnsafeMutableBytes { bytes in
        proc_pidpath(pid, bytes.baseAddress, UInt32(bytes.count))
    }
    var caller = stat()
    var binary = stat()
    return length > 0 && stat(String(cString: buffer), &caller) == 0 &&
        stat(installed.appendingPathComponent("Contents/MacOS/Cod").path, &binary) == 0 &&
        caller.st_dev == binary.st_dev && caller.st_ino == binary.st_ino
}

#if !COD_UPDATE_FIXTURE
private func verifyCaller(_ installed: URL) throws {
    let applications = ["/Applications", manager.homeDirectoryForCurrentUser.appendingPathComponent("Applications").path]
    let parent = installed.deletingLastPathComponent().path
    guard applications.contains(where: { canonicalPath($0) == parent }) else {
        throw UpdateError("Cod must be installed in Applications to restart automatically.")
    }
    guard runsInstalledExecutable(getppid(), installed: installed) else {
        throw UpdateError("The updater was not started by this Cod installation.")
    }
}

private func verifyImageLocation(_ image: URL, receipt: URL, version: String) throws {
    let entry = image.deletingLastPathComponent()
    guard entry.deletingLastPathComponent() == receipt.deletingLastPathComponent(),
          entry.lastPathComponent.hasPrefix("v\(version)-"),
          image.lastPathComponent == "Cod-\(version)-macOS-arm64.dmg",
          canonicalPath(image.path) == image.path else {
        throw UpdateError("The update image is outside the verified cache.")
    }
}
#endif

private func stageApp(image: URL, installed: URL, version: String) throws -> InstallTransaction {
    guard hasQuarantine(image) else {
        throw UpdateError("The verified disk image is missing its download metadata.")
    }
    let previous = try FileIdentity(installed)
    let staging = try temporarySibling(of: installed)
    let mount = staging.appendingPathComponent("mount", isDirectory: true)
    let stagedApp = staging.appendingPathComponent("Cod.app", isDirectory: true)
    // Keep the mount until copying finishes. Never remove a directory while it
    // still contains the mounted filesystem.
    var mounted = false
    do {
        try manager.createDirectory(at: mount, withIntermediateDirectories: false)
        try run("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-mountpoint", mount.path, image.path],
                failure: "Could not mount the verified update disk image.")
        mounted = (try? FileIdentity(mount).device) != previous.device
        guard mounted else {
            throw UpdateError("The verified disk image could not be mounted in its staging directory.")
        }
        try run("/usr/bin/ditto", ["--qtn", mount.appendingPathComponent("Cod.app").path, stagedApp.path],
                failure: "Could not copy Cod from the verified disk image.")
        try run("/usr/bin/hdiutil", ["detach", mount.path], failure: "Could not eject the update disk image.")
        mounted = false
        try manager.removeItem(at: mount)
        guard try bundleVersion(stagedApp) == version,
              hasQuarantine(stagedApp),
              hasQuarantine(stagedApp.appendingPathComponent("Contents/MacOS/Cod")) else {
            throw UpdateError("The verified app could not be staged with its download metadata intact.")
        }
        try run("/usr/bin/codesign", ["--verify", "--deep", "--strict", stagedApp.path],
                failure: "The staged copy of Cod failed signature verification.")
        // The downloaded image is quarantined before it is mounted, and the
        // candidate is verified above before it can replace the installed app.
        // Do not carry that quarantine onto the installed bundle: an ad-hoc
        // signed Cod build is otherwise launched through App Translocation,
        // changing its executable path and invalidating Keychain and managed
        // agent-hook identities on every launch.
        try run("/usr/bin/xattr", ["-dr", "com.apple.quarantine", stagedApp.path],
                failure: "Could not make the verified Cod update launch from Applications.")
        guard !hasQuarantine(stagedApp),
              !hasQuarantine(stagedApp.appendingPathComponent("Contents/MacOS/Cod")) else {
            throw UpdateError("The verified Cod update remained quarantined.")
        }
        let candidate = try FileIdentity(stagedApp)
        guard previous.device == candidate.device else {
            throw UpdateError("The update could not be staged on the installed app’s volume.")
        }
        return InstallTransaction(installedPath: installed.path, stagingPath: staging.path,
                                  version: version, previous: previous, candidate: candidate)
    } catch {
        let mountDevice = try? FileIdentity(mount).device
        if mounted || (mountDevice != nil && mountDevice != previous.device) {
            mounted = (try? run("/usr/bin/hdiutil", ["detach", mount.path],
                                failure: "Could not eject the update disk image.")) == nil
        }
        if !mounted { try? manager.removeItem(at: staging) }
        throw error
    }
}

private func watchExit(of parent: pid_t) throws -> Int32 {
    let queue = kqueue()
    guard queue >= 0 else {
        throw UpdateError("Could not watch for Cod to quit.")
    }
    var event = kevent(ident: UInt(parent), filter: Int16(EVFILT_PROC),
                       flags: UInt16(EV_ADD | EV_ONESHOT), fflags: UInt32(NOTE_EXIT),
                       data: 0, udata: nil)
    guard kevent(queue, &event, 1, nil, 0, nil) == 0 else {
        close(queue)
        throw UpdateError("Could not watch for Cod to quit.")
    }
    return queue
}

private func desktopParentToken(_ parent: pid_t, installed: URL) -> audit_token_t? {
    var token = audit_token_t()
    var size = socklen_t(MemoryLayout<audit_token_t>.size)
    // The stdin socket identifies its creator, including the PID generation.
    guard getsockopt(STDIN_FILENO, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &size) == 0,
          size == MemoryLayout<audit_token_t>.size else { return nil }
    let peerPID = token.val.5 // Darwin's PID slot in audit_token_t.
    guard peerPID == UInt32(parent), runsInstalledExecutable(parent, installed: installed) else {
        return nil
    }
    return token
}

private func didExit(_ queue: Int32, parent: pid_t, within seconds: Int) throws -> Bool {
    var event = kevent()
    var timeout = timespec(tv_sec: seconds, tv_nsec: 0)
    let count = kevent(queue, nil, 0, &event, 1, &timeout)
    if count == 0 { return false }
    guard count == 1, event.ident == UInt(parent), event.flags & UInt16(EV_ERROR) == 0,
          event.fflags & UInt32(NOTE_EXIT) != 0 else {
        throw UpdateError("Could not confirm Cod had quit.")
    }
    return true
}

private func finishQuit(_ queue: Int32, parent: pid_t, parentToken: audit_token_t?, grace: Int) throws {
    #if COD_UPDATE_FIXTURE
    let quitGrace = 1
    #else
    let quitGrace = grace
    #endif
    if try !didExit(queue, parent: parent, within: quitGrace) {
        // Commit follows durable shutdown. Native teardown can still hang.
        if var token = parentToken { _ = proc_signal_with_audittoken(&token, SIGKILL) }
        guard try didExit(queue, parent: parent, within: 5) else {
            throw UpdateError("Cod did not finish quitting.")
        }
    }
}

private func showMessage(_ title: String, _ detail: String, buttons: [String]) -> NSApplication.ModalResponse {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = detail
    for button in buttons { alert.addButton(withTitle: button) }
    return alert.runModal()
}

private func installedLaunchOptions(replacement: Bool) -> NSWorkspace.OpenConfiguration {
    let options = NSWorkspace.OpenConfiguration()
    options.promptsUserIfNeeded = !replacement
    options.allowsRunningApplicationSubstitution = false
    // A replacement may have the same registered URL as the exited process.
    // Ask Launch Services to start it without sending that process a reopen event.
    options.createsNewApplicationInstance = replacement
    return options
}

private func liveInstalledApp(_ installed: URL) -> NSRunningApplication? {
    runningApplications(at: installed).first {
        runsInstalledExecutable($0.processIdentifier, installed: installed)
    }
}

private func openInstalledApp(
    _ installed: URL,
    replacement: Bool = false,
    completion: @escaping (NSRunningApplication?) -> Void
) {
    if replacement, let running = liveInstalledApp(installed) {
        completion(running)
        return
    }
    NSWorkspace.shared.openApplication(at: installed,
                                       configuration: installedLaunchOptions(replacement: replacement)) { app, error in
        DispatchQueue.main.async { completion(error == nil ? app : nil) }
    }
}

private func restore(_ transaction: InstallTransaction) throws {
    guard runningApplications(at: transaction.installed).isEmpty, !hasTranslocatedCod() else {
        throw UpdateError("Quit the updated Cod before restoring its previous version.")
    }
    try transaction.verify(installed: transaction.installed)
    // A record whose candidate app is not the installed app belongs to an
    // update that never finished. It can neither be completed nor restored.
    guard try FileIdentity(transaction.installed) == transaction.candidate else {
        throw UpdateError("The saved update is stale.")
    }
    try transaction.exchange(from: transaction.candidate, to: transaction.previous)
}

private func resolveLaunchFailure(_ transaction: InstallTransaction) {
    let choice = showMessage(
        "Couldn’t open Cod \(transaction.version)",
        "If macOS says it blocked Cod, open Privacy & Security and choose Open Anyway. The update and the previous version are both still available.",
        buttons: ["Keep Update", "Restore Previous Version"])
    if choice == .alertSecondButtonReturn {
        do {
            try restore(transaction)
            openInstalledApp(transaction.installed) { _ in exit(0) }
            return
        } catch {
            _ = showMessage("Couldn’t restore Cod", error.localizedDescription, buttons: ["OK"])
        }
    }
    exit(0)
}

private func awaitHealth(
    _ app: NSRunningApplication?,
    transaction: InstallTransaction,
    receipt: URL,
    deadline: Date
) {
    if !manager.fileExists(atPath: receipt.path) { exit(0) }
    // A concurrent manual open can own the single-instance lock before the
    // helper’s new process. Adopt the live installation if that process exits.
    guard let running = app.flatMap({ $0.isTerminated ? nil : $0 }) ??
            liveInstalledApp(transaction.installed) else {
        resolveLaunchFailure(transaction)
        return
    }
    // A slow but still-running app keeps its backup. Its eventual ready
    // renderer is independently able to complete the transaction.
    if Date() >= deadline { exit(0) }
    DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
        awaitHealth(running, transaction: transaction, receipt: receipt, deadline: deadline)
    }
}

private func launchUpdate(_ transaction: InstallTransaction, receipt: URL) -> Never {
    #if COD_UPDATE_FIXTURE
    // The isolated fixture exercises the exact filesystem transaction without
    // launching a desktop app or accepting a security prompt.
    exit(0)
    #else
    DispatchQueue.main.async {
        openInstalledApp(transaction.installed, replacement: true) { app in
            awaitHealth(app, transaction: transaction, receipt: receipt,
                        deadline: Date().addingTimeInterval(90))
        }
    }
    dispatchMain()
    #endif
}

private func runningApplications(at installed: URL, excluding parent: pid_t? = nil) -> [NSRunningApplication] {
    NSWorkspace.shared.runningApplications.filter {
        $0.processIdentifier != parent &&
            $0.bundleURL.flatMap { canonicalPath($0.path) } == installed.path && !$0.isTerminated
    }
}

private func hasTranslocatedCod() -> Bool {
    #if COD_UPDATE_FIXTURE
    return false
    #else
    return NSRunningApplication.runningApplications(withBundleIdentifier: bundleIdentifier).contains {
        !$0.isTerminated && $0.bundleURL?.path.contains("/AppTranslocation/") == true
    }
    #endif
}

private func receiptURL(_ storagePath: String) throws -> URL {
    let storage = URL(fileURLWithPath: storagePath, isDirectory: true)
    var info = stat()
    guard storage.lastPathComponent == "release-updates",
          canonicalPath(storage.path) == storage.path,
          lstat(storage.path, &info) == 0,
          info.st_mode & S_IFMT == S_IFDIR,
          info.st_mode & 0o077 == 0,
          info.st_uid == getuid() else {
        throw UpdateError("The update record directory is not private.")
    }
    return storage.appendingPathComponent(receiptName)
}

private func readTransaction(receipt: URL, installed: URL) throws -> InstallTransaction? {
    let descriptor = open(receipt.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    if descriptor < 0, errno == ENOENT { return nil }
    guard descriptor >= 0 else { throw UpdateError("The update record is invalid.") }
    let file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    defer { try? file.close() }
    var info = stat()
    guard fstat(descriptor, &info) == 0,
          info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
          info.st_uid == getuid(), info.st_size <= 4096 else {
        throw UpdateError("The update record is invalid.")
    }
    let data = try file.read(upToCount: 4097) ?? Data()
    let transaction = try JSONDecoder().decode(InstallTransaction.self, from: data)
    try transaction.verify(installed: installed)
    return transaction
}

private func complete(receipt: URL, installed: URL, version: String) throws {
    guard let transaction = try readTransaction(receipt: receipt, installed: installed) else { return }
    let identity = try FileIdentity(installed)
    if identity == transaction.candidate, version == transaction.version {
        try transaction.discardStaging(transaction.previous)
    } else if identity == transaction.previous {
        // The update was rolled back. The staged app is not the installed one
        // and can no longer be restored, so it is discarded with the record.
        try transaction.discardStaging(transaction.candidate)
    } else {
        // The staged app is neither the installed app nor its backup, so the
        // record belongs to an update that never finished.
        throw UpdateError("The saved update is stale.")
    }
    try manager.removeItem(at: receipt)
}

private func saveTransaction(_ transaction: InstallTransaction, to receipt: URL) throws {
    let temporary = receipt.deletingLastPathComponent()
        .appendingPathComponent(".install-\(UUID().uuidString)")
    defer { try? manager.removeItem(at: temporary) }
    try JSONEncoder().encode(transaction).write(to: temporary, options: .withoutOverwriting)
    let file = try FileHandle(forWritingTo: temporary)
    defer { try? file.close() }
    try file.synchronize()
    guard renamex_np(temporary.path, receipt.path, UInt32(RENAME_EXCL)) == 0 else {
        throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
    }
}

private func install(receipt: URL, installed: URL, version: String, image: URL) throws {
    var existing = stat()
    guard lstat(receipt.path, &existing) != 0, errno == ENOENT else {
        throw UpdateError("Another Cod update is waiting to finish.")
    }
    let parent = getppid()
    guard parent > 1 else { throw UpdateError("The updater could not identify Cod.") }
    let queue = try watchExit(of: parent)
    defer { close(queue) }
    let parentToken = desktopParentToken(parent, installed: installed)
    let transaction = try stageApp(image: image, installed: installed, version: version)
    guard readCommit() else {
        try transaction.discardStaging(transaction.candidate)
        return
    }

    do {
        try finishQuit(queue, parent: parent, parentToken: parentToken, grace: 30)
        guard runningApplications(at: installed, excluding: parent).isEmpty, !hasTranslocatedCod() else {
            throw UpdateError("Another Cod window is still running from this installation.")
        }
        try transaction.verify(installed: installed)
        try saveTransaction(transaction, to: receipt)
        do {
            try transaction.exchange(from: transaction.previous, to: transaction.candidate)
        } catch {
            try? manager.removeItem(at: receipt)
            throw error
        }
    } catch {
        try? transaction.discardStaging(transaction.candidate)
        #if COD_UPDATE_FIXTURE
        throw error
        #else
        DispatchQueue.main.async {
            _ = showMessage("Couldn’t install Cod \(version)",
                            "The installed app was kept. \(error.localizedDescription)",
                            buttons: ["Open Cod"])
            openInstalledApp(installed) { _ in exit(0) }
        }
        dispatchMain()
        #endif
    }
    launchUpdate(transaction, receipt: receipt)
}

private func readCommit() -> Bool {
    print("ready")
    fflush(stdout)
    return readLine() == "commit"
}

do {
    let args = CommandLine.arguments
    #if COD_UPDATE_FIXTURE
    if args.count == 4, args[1] == "launch-policy", let pid = pid_t(args[3]) {
        let installed = URL(fileURLWithPath: args[2], isDirectory: true)
        let replacement = installedLaunchOptions(replacement: true)
        let ordinary = installedLaunchOptions(replacement: false)
        let result = [
            "freshReplacement": replacement.createsNewApplicationInstance,
            "replacementPrompts": replacement.promptsUserIfNeeded,
            "ordinaryPrompts": ordinary.promptsUserIfNeeded,
            "ordinaryFresh": ordinary.createsNewApplicationInstance,
            "matchesInstalledExecutable": runsInstalledExecutable(pid, installed: installed)
        ]
        FileHandle.standardOutput.write(try JSONEncoder().encode(result))
        exit(0)
    }
    #endif
    if args.count == 3, args[1] == "watch-quit" {
        let parent = getppid()
        let installed = URL(fileURLWithPath: args[2], isDirectory: true)
        guard parent > 1, let token = desktopParentToken(parent, installed: installed) else { exit(0) }
        let queue = try watchExit(of: parent)
        if readCommit() { try finishQuit(queue, parent: parent, parentToken: token, grace: 5) }
        exit(0)
    }
    guard args.count >= 5 else { throw UpdateError("Missing update arguments.") }
    let receipt = try receiptURL(args[2])
    let installed = URL(fileURLWithPath: args[3], isDirectory: true)
    guard installed.lastPathComponent == "Cod.app",
          canonicalPath(installed.path) == installed.path,
          try bundleVersion(installed) == args[4] else {
        throw UpdateError("The update did not identify the installed Cod app.")
    }
    #if !COD_UPDATE_FIXTURE
    try verifyCaller(installed)
    #else
    if args[1] == "restore",
       let transaction = try readTransaction(receipt: receipt, installed: installed) {
        try restore(transaction)
        exit(0)
    }
    #endif
    switch args[1] {
    case "install" where args.count == 7:
        let image = URL(fileURLWithPath: args[6])
        #if !COD_UPDATE_FIXTURE
        try verifyImageLocation(image, receipt: receipt, version: args[5])
        #endif
        try install(receipt: receipt, installed: installed, version: args[5], image: image)
    case "complete" where args.count == 5:
        try complete(receipt: receipt, installed: installed, version: args[4])
    default:
        throw UpdateError("Unknown update operation.")
    }
} catch {
    FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
    exit(1)
}
