import Foundation
import Security
import CryptoKit
import Darwin

struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ message: String) { description = message }
}

let files = FileManager.default
let flags = SecCSFlags(rawValue: 0)
let identifier = "com.stablyai.orca"

func nowMicros() -> UInt64 {
    var tv = timeval()
    gettimeofday(&tv, nil)
    return UInt64(tv.tv_sec) * 1_000_000 + UInt64(tv.tv_usec)
}

func identity(_ path: String) throws -> String {
    var info = stat()
    guard path.hasPrefix("/"), realpathString(path) == path,
          lstat(path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR else { throw Failure("Unsafe directory") }
    return "\(info.st_dev):\(info.st_ino)"
}

func realpathString(_ path: String) -> String? {
    guard let resolved = realpath(path, nil) else { return nil }
    defer { free(resolved) }
    return String(cString: resolved)
}

func hex<Bytes: Sequence>(_ bytes: Bytes) -> String where Bytes.Element == UInt8 {
    bytes.map { String(format: "%02x", $0) }.joined()
}

struct Signature: Codable {
    let fingerprint: String
    let signer: String
    let requirement: String
    let cdhash: String
    let native: Bool
}

func inspect(_ path: String, deep: Bool = false) throws -> Signature {
    var codeRef: SecStaticCode?
    var infoRef: CFDictionary?
    var requirement: SecRequirement?
    var text: CFString?
    let checks = deep ? SecCSFlags(rawValue: kSecCSCheckAllArchitectures | kSecCSStrictValidate | kSecCSCheckNestedCode) : flags
    guard SecStaticCodeCreateWithPath(URL(fileURLWithPath: path) as CFURL, flags, &codeRef) == 0,
          let code = codeRef, SecStaticCodeCheckValidity(code, checks, nil) == 0,
          SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &infoRef) == 0,
          let info = infoRef as? [String: Any], info[kSecCodeInfoIdentifier as String] as? String == identifier,
          let hash = info[kSecCodeInfoUnique as String] as? Data,
          let chain = info[kSecCodeInfoCertificates as String] as? [SecCertificate], let leaf = chain.first,
          SecCodeCopyDesignatedRequirement(code, flags, &requirement) == 0, let requirement,
          SecRequirementCopyString(requirement, flags, &text) == 0, let text else { throw Failure("invalid-signature") }
    let bytes = SecCertificateCopyData(leaf) as Data
    let name = SecCertificateCopySubjectSummary(leaf) as String? ?? ""
    let native = name.hasPrefix("Developer ID Application:") || chain.count != 1
    if native {
        var apple: SecRequirement?
        let policy = "anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"
        guard name.hasPrefix("Developer ID Application:"), chain.count >= 3,
              let team = info[kSecCodeInfoTeamIdentifier as String] as? String, team.count == 10, name.hasSuffix("(\(team))"),
              SecRequirementCreateWithString(policy as CFString, flags, &apple) == 0,
              SecStaticCodeCheckValidity(code, flags, apple) == 0 else { throw Failure("invalid-signature") }
    } else {
        var trust: SecTrust?
        guard !name.isEmpty, SecCertificateCopyNormalizedIssuerSequence(leaf) == SecCertificateCopyNormalizedSubjectSequence(leaf),
              SecTrustCreateWithCertificates(leaf, SecPolicyCreateBasicX509(), &trust) == 0, let trust,
              SecTrustSetNetworkFetchAllowed(trust, false) == 0,
              SecTrustSetAnchorCertificates(trust, [leaf] as CFArray) == 0,
              SecTrustEvaluateWithError(trust, nil) else { throw Failure("invalid-signature") }
    }
    return Signature(fingerprint: hex(SHA256.hash(data: bytes)), signer: hex(Insecure.SHA1.hash(data: bytes)),
                     requirement: text as String, cdhash: hex(hash), native: native)
}

func hexDecode(_ string: String) -> Data? {
    let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
    let bytes = Array(trimmed.utf8)
    guard bytes.count >= 2 && bytes.count % 2 == 0 else { return nil }
    func nibble(_ byte: UInt8) -> UInt8? {
        switch byte {
        case 48...57: return byte - 48
        case 65...70: return byte - 55
        case 97...102: return byte - 87
        default: return nil
        }
    }
    var data = Data(capacity: bytes.count / 2)
    var index = 0
    while index < bytes.count {
        guard let high = nibble(bytes[index]), let low = nibble(bytes[index + 1]) else { return nil }
        data.append((high << 4) | low)
        index += 2
    }
    return data
}

func partitionLabelAllowsCodesign(_ label: String) -> Bool {
    // SecACLCopyContents returns kSecACLAuthorizationPartitionID labels as hex-encoded XML plists on macOS login keychains.
    let candidates = [hexDecode(label), label.data(using: .utf8)].compactMap { $0 }
    for data in candidates {
        var format = PropertyListSerialization.PropertyListFormat.xml
        if let plist = try? PropertyListSerialization.propertyList(from: data, options: [], format: &format) as? [String: Any],
           format == .xml,
           let partitions = plist["Partitions"] as? [String] {
            return partitions.contains("apple-tool:")
        }
    }
    return false
}

// Verify partition list (set via `security set-key-partition-list -S apple-tool:,apple:,codesign:`) allows non-interactive codesign.
func partitionAllowsCodesign(_ access: SecAccess) -> Bool {
    var partitionACLs = (SecAccessCopyMatchingACLList(access, kSecACLAuthorizationPartitionID) as? [SecACL]) ?? []
    if partitionACLs.isEmpty {
        var allACLs: CFArray?
        if SecAccessCopyACLList(access, &allACLs) == 0, let list = allACLs as? [SecACL] {
            let targetAuth = kSecACLAuthorizationPartitionID as String
            partitionACLs = list.filter { acl in
                (SecACLCopyAuthorizations(acl) as? [String])?.contains(targetAuth) == true
            }
        }
    }
    if partitionACLs.isEmpty { return true }
    for acl in partitionACLs {
        var apps: CFArray?
        var label: CFString?
        var prompt = SecKeychainPromptSelector()
        guard SecACLCopyContents(acl, &apps, &label, &prompt) == 0, prompt.rawValue & 1 == 0,
              let text = label as String? else { continue }
        if partitionLabelAllowsCodesign(text) { return true }
    }
    return false
}

func checkKey(_ path: String, _ fingerprint: String) throws {
    var store: SecKeychain?
    var status = SecKeychainStatus()
    guard SecKeychainSetUserInteractionAllowed(false) == 0, SecKeychainOpen(path, &store) == 0, let store,
          SecKeychainGetStatus(store, &status) == 0, status & UInt32(kSecUnlockStateStatus) != 0 else { throw Failure("keychain-locked") }
    let query: [CFString: Any] = [kSecClass: kSecClassIdentity, kSecMatchSearchList: [store],
                                  kSecReturnRef: true, kSecMatchLimit: kSecMatchLimitAll]
    var items: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &items) == 0, let identities = items as? [SecIdentity] else { throw Failure("key-unavailable") }
    for item in identities {
        var certificate: SecCertificate?
        var key: SecKey?
        guard SecIdentityCopyCertificate(item, &certificate) == 0, let certificate,
              hex(SHA256.hash(data: SecCertificateCopyData(certificate) as Data)) == fingerprint,
              SecIdentityCopyPrivateKey(item, &key) == 0, let key else { continue }
        let values = SecCertificateCopyValues(certificate, [kSecOIDX509V1ValidityNotBefore, kSecOIDX509V1ValidityNotAfter] as CFArray, nil) as? [String: Any]
        func date(_ oid: CFString) -> Double? { (values?[oid as String] as? [String: Any])?[kSecPropertyKeyValue as String] as? Double }
        let now = Date.timeIntervalSinceReferenceDate
        var access: SecAccess?
        guard let start = date(kSecOIDX509V1ValidityNotBefore), let end = date(kSecOIDX509V1ValidityNotAfter), start <= now, now <= end,
              SecKeychainItemCopyAccess(unsafeBitCast(key, to: SecKeychainItem.self), &access) == 0, let access,
              partitionAllowsCodesign(access),
              let permissions = SecAccessCopyMatchingACLList(access, kSecACLAuthorizationSign) as? [SecACL] else { continue }
        for permission in permissions {
            var apps: CFArray?
            var label: CFString?
            var prompt = SecKeychainPromptSelector()
            guard SecACLCopyContents(permission, &apps, &label, &prompt) == 0, prompt.rawValue & 1 == 0 else { continue }
            if apps == nil { return }
            for app in apps as? [SecTrustedApplication] ?? [] {
                var data: CFData?
                if SecTrustedApplicationCopyData(app, &data) == 0, let data,
                   String(decoding: (data as Data).prefix(while: { $0 != 0 }), as: UTF8.self) == "/usr/bin/codesign" { return }
            }
        }
    }
    throw Failure("key-unavailable")
}

func processInfo(_ pid: Int32) -> proc_bsdinfo? {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout.size(ofValue: info))
    return proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size ? info : nil
}

func started(_ pid: Int32) -> UInt64? {
    guard let info = processInfo(pid) else { return nil }
    return info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec
}

struct ProcessArgs: Codable {
    let argv: [String]
    let envp: [String]
}

func parseProcessArgs(_ buffer: [UInt8]) -> ProcessArgs? {
    let actual = buffer.count
    guard actual >= MemoryLayout<Int32>.size else { return nil }
    let argc = buffer.withUnsafeBytes { $0.loadUnaligned(as: Int32.self) }
    guard argc >= 0, argc < 65536 else { return nil }
    var cursor = MemoryLayout<Int32>.size
    // Skip exec_path C string (must be NUL-terminated inside buffer).
    while cursor < actual && buffer[cursor] != 0 { cursor += 1 }
    guard cursor < actual else { return nil }
    // Skip NUL alignment padding between exec_path and argv[0].
    while cursor < actual && buffer[cursor] == 0 { cursor += 1 }

    func readCString() -> String? {
        guard cursor < actual else { return nil }
        let start = cursor
        while cursor < actual && buffer[cursor] != 0 { cursor += 1 }
        guard cursor < actual else { return nil }
        let value = String(decoding: buffer[start..<cursor], as: UTF8.self)
        cursor += 1
        return value
    }

    var argv: [String] = []
    argv.reserveCapacity(Int(argc))
    for _ in 0..<argc {
        guard let arg = readCString() else { return nil }
        argv.append(arg)
    }
    guard argv.count == Int(argc) else { return nil }

    // envp immediately follows argv[argc-1]\0; stop on the first empty string so empty envp never scans into XNU apple[].
    var envp: [String] = []
    while cursor < actual {
        if buffer[cursor] == 0 { break }
        guard let entry = readCString(), !entry.isEmpty else { break }
        if entry.contains("=") { envp.append(entry) }
    }
    return ProcessArgs(argv: argv, envp: envp)
}

func readProcessArgs(_ pid: Int32) -> ProcessArgs? {
    let maxSize = 8 * 1024 * 1024
    var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
    var size = 0
    guard sysctl(&mib, 3, nil, &size, nil, 0) == 0,
          size >= MemoryLayout<Int32>.size, size <= maxSize else { return nil }
    for attempt in 0..<3 {
        let cap = min(maxSize, max(size + 4096, size * (attempt + 1)))
        var buffer = [UInt8](repeating: 0, count: cap)
        var actual = cap
        if sysctl(&mib, 3, &buffer, &actual, nil, 0) == 0 {
            return parseProcessArgs(Array(buffer.prefix(actual)))
        }
        guard errno == ENOMEM, cap < maxSize else { return nil }
        var grown = 0
        if sysctl(&mib, 3, nil, &grown, nil, 0) == 0, grown > cap, grown <= maxSize {
            size = grown
        } else {
            size = min(maxSize, cap * 2)
        }
    }
    return nil
}

func hasRunAsNodeEnv(_ envp: [String]) -> Bool {
    for entry in envp where entry.hasPrefix("ELECTRON_RUN_AS_NODE=") {
        let value = entry.dropFirst("ELECTRON_RUN_AS_NODE=".count)
        if !value.isEmpty && value != "0" { return true }
    }
    return false
}

func hasNonGuiScriptArg(_ argv: [String], bundlePath: String) -> Bool {
    let resourcesPrefix = bundlePath + "/Contents/Resources/"
    for arg in argv.dropFirst() {
        guard !arg.hasPrefix("-"), arg.hasPrefix(resourcesPrefix) else { continue }
        let sub = String(arg.dropFirst(resourcesPrefix.count))
        if (sub.hasPrefix("connectors/") && sub.hasSuffix(".mjs")) ||
           sub.hasPrefix("app.asar.unpacked/out/cli/") ||
           sub == "app.asar.unpacked/out/main/daemon-entry.js" ||
           sub == "app.asar.unpacked/out/main/plugin-host-entry.js" ||
           sub == "app.asar.unpacked/out/main/session-scanner-service-entry.js" {
            return true
        }
    }
    return false
}

// Only interactive GUI processes must drain before APFS RENAME_SWAP or be terminated on rollback;
// long-lived daemons, terminal PTY hosts, agent wrappers, MCP servers, and crashpad handlers must survive untouched.
func isInteractiveGuiProcess(relativePath rel: String, bundlePath: String, args: ProcessArgs?) -> Bool {
    if rel == "Contents/MacOS/Orca" {
        guard let args else { return true }
        if hasRunAsNodeEnv(args.envp) || hasNonGuiScriptArg(args.argv, bundlePath: bundlePath) { return false }
        return true
    }
    if rel.hasPrefix("Contents/Frameworks/Orca Helper.app/") ||
       rel.hasPrefix("Contents/Frameworks/Orca Helper (") {
        guard let args else { return true }
        if hasRunAsNodeEnv(args.envp) { return false }
        return args.argv.dropFirst().contains { $0.hasPrefix("--type=") }
    }
    if rel.hasPrefix("Contents/Resources/Orca Menu Bar.app/") ||
       rel.hasPrefix("Contents/Resources/Orca Computer Use.app/") ||
       rel == "Contents/Resources/bin/orca-sidecar" {
        return true
    }
    return false
}

func isBundleGuiPid(_ pid: Int32, in path: String, uid: uid_t) -> Bool {
    let prefix = path + "/"
    var bytes = [CChar](repeating: 0, count: 4096)
    if proc_pidpath(pid, &bytes, 4096) > 0 {
        let execPath = String(cString: bytes)
        guard execPath.hasPrefix(prefix) else { return false }
        guard let info = processInfo(pid), info.pbi_status != SZOMB else { return false }
        let rel = String(execPath.dropFirst(prefix.count))
        if let args = readProcessArgs(pid) {
            return isInteractiveGuiProcess(relativePath: rel, bundlePath: path, args: args)
        }
        guard let again = processInfo(pid), again.pbi_status != SZOMB else { return false }
        return isInteractiveGuiProcess(relativePath: rel, bundlePath: path, args: nil)
    }
    let err = errno
    // ESRCH: already exited; ENOENT: process running from an unlinked/other executable, not this intact bundle.
    if err == ESRCH || err == ENOENT { return false }
    guard let info = processInfo(pid), info.pbi_uid == uid, info.pbi_status != SZOMB else { return false }
    if proc_name(pid, &bytes, 4096) > 0 {
        let name = String(cString: bytes)
        if name == "Orca" {
            if let args = readProcessArgs(pid),
               hasRunAsNodeEnv(args.envp) || hasNonGuiScriptArg(args.argv, bundlePath: path) {
                return false
            }
            return true
        }
        if name == "Orca Helper" || name.hasPrefix("Orca Helper (") {
            guard let args = readProcessArgs(pid) else { return true }
            if hasRunAsNodeEnv(args.envp) { return false }
            return args.argv.dropFirst().contains { $0.hasPrefix("--type=") }
        }
        return name == "Orca Menu Bar" || name == "Orca Computer Use" || name == "orca-sidecar"
    }
    if let again = processInfo(pid), again.pbi_uid == uid, again.pbi_status != SZOMB {
        return true
    }
    return false
}

func running(_ path: String) -> Bool {
    let capacity = proc_listallpids(nil, 0) + 1024
    var pids = [Int32](repeating: 0, count: Int(capacity))
    let count = proc_listallpids(&pids, capacity * 4)
    if count <= 0 || count >= capacity { return true }
    let selfPid = getpid()
    let uid = getuid()
    for pid in pids.prefix(Int(count)) where pid > 0 && pid != selfPid {
        if isBundleGuiPid(pid, in: path, uid: uid) { return true }
    }
    return false
}

func bundleProcesses(_ path: String, startedAtOrAfter minStart: UInt64) -> [Int32] {
    let capacity = proc_listallpids(nil, 0) + 1024
    var pids = [Int32](repeating: 0, count: Int(capacity))
    let count = proc_listallpids(&pids, capacity * 4)
    guard count > 0, count < capacity else { return [] }
    let selfPid = getpid()
    let uid = getuid()
    let prefix = path + "/"
    var bytes = [CChar](repeating: 0, count: 4096)
    var matched: [Int32] = []
    for pid in pids.prefix(Int(count)) where pid > 0 && pid != selfPid {
        guard proc_pidpath(pid, &bytes, 4096) > 0 else { continue }
        let execPath = String(cString: bytes)
        guard execPath.hasPrefix(prefix),
              let info = processInfo(pid),
              info.pbi_uid == uid,
              info.pbi_status != SZOMB else { continue }
        let start = info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec
        guard start >= minStart else { continue }
        let rel = String(execPath.dropFirst(prefix.count))
        if isInteractiveGuiProcess(relativePath: rel, bundlePath: path, args: readProcessArgs(pid)) {
            matched.append(pid)
        }
    }
    return matched
}

func terminateBundleProcesses(_ path: String, since swapTime: UInt64) {
    #if UPDATE_TEST
    let termWait = 2.0
    let killWait = 2.0
    #else
    let termWait = 5.0
    let killWait = 5.0
    #endif
    let initial = bundleProcesses(path, startedAtOrAfter: swapTime)
    for pid in initial { _ = kill(pid, SIGTERM) }
    let termDeadline = ProcessInfo.processInfo.systemUptime + termWait
    while ProcessInfo.processInfo.systemUptime < termDeadline {
        let remaining = bundleProcesses(path, startedAtOrAfter: swapTime)
        if remaining.isEmpty && !running(path) { return }
        for pid in remaining { _ = kill(pid, SIGTERM) }
        usleep(100000)
    }
    let stubborn = bundleProcesses(path, startedAtOrAfter: swapTime)
    for pid in stubborn { _ = kill(pid, SIGKILL) }
    let killDeadline = ProcessInfo.processInfo.systemUptime + killWait
    while ProcessInfo.processInfo.systemUptime < killDeadline {
        if bundleProcesses(path, startedAtOrAfter: swapTime).isEmpty && !running(path) { return }
        usleep(100000)
    }
}

func isLockHolderAlive(_ lockPath: String) -> Bool {
    guard let data = try? Data(contentsOf: URL(fileURLWithPath: lockPath)),
          let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let pidNum = value["pid"] as? NSNumber else {
        return false
    }
    let holderPid = pidNum.int32Value
    guard holderPid > 0 else { return false }
    if let startedNum = value["startedAt"] as? NSNumber {
        let expectedStart = startedNum.uint64Value
        if let current = started(holderPid) {
            return current == expectedStart
        }
        return kill(holderPid, 0) == 0
    }
    return kill(holderPid, 0) == 0 || errno == EPERM
}

func cleanupResidualUpdateDirs(beside target: String) {
    let parent = URL(fileURLWithPath: target).deletingLastPathComponent()
    guard let entries = try? files.contentsOfDirectory(atPath: parent.path) else { return }
    for entry in entries where entry.hasPrefix(".nipcat-update-") {
        let path = parent.appendingPathComponent(entry).path
        var info = stat()
        guard lstat(path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR, !running(path) else { continue }
        try? files.removeItem(atPath: path)
    }
}

struct Plan: Codable {
    let target, candidate, profile, version, nonce, lock, shipIt, parentID, oldID, newID, oldHash, newHash, fingerprint: String
    let pid: Int32
    var root: URL { URL(fileURLWithPath: candidate).deletingLastPathComponent().deletingLastPathComponent() }
    var lockURL: URL { URL(fileURLWithPath: lock) }
    var journal: URL { lockURL.deletingLastPathComponent().appendingPathComponent("nipcat-transaction.json") }
    var ack: URL { root.appendingPathComponent("health.json") }

    func record(_ state: String, reason: String = "") throws {
        let data = try JSONSerialization.data(withJSONObject: ["state": state, "target": target, "candidate": candidate,
            "nonce": nonce, "version": version, "pid": getpid(), "oldID": oldID, "newID": newID, "profile": profile, "reason": reason])
        try data.write(to: journal, options: .atomic)
        let handle = try FileHandle(forWritingTo: journal)
        try handle.synchronize()
        try handle.close()
    }

    func valid(_ swapped: Bool) throws {
        let old = swapped ? candidate : target
        let new = swapped ? target : candidate
        let owners = lockURL.deletingLastPathComponent().appendingPathComponent("shipit-staging-owners")
        if files.fileExists(atPath: owners.path) {
            for owner in try files.contentsOfDirectory(atPath: owners.path) {
                if let process = Int32(owner), process > 0, kill(process, 0) == 0 || errno == EPERM { throw Failure("ShipIt staging active") }
            }
        }
        guard ownsLock(), !files.fileExists(atPath: shipIt),
              try identity(URL(fileURLWithPath: target).deletingLastPathComponent().path) == parentID,
              try identity(old) == oldID, try identity(new) == newID,
              oldID.split(separator: ":").first == newID.split(separator: ":").first,
              oldID != newID else { throw Failure("Transaction changed") }
        let original = try inspect(old, deep: true)
        let replacement = try inspect(new, deep: true)
        guard !original.native, original.cdhash == oldHash, replacement.cdhash == newHash,
              original.fingerprint == fingerprint, replacement.fingerprint == fingerprint else { throw Failure("Signature changed") }
    }

    func ownsLock() -> Bool {
        guard let data = try? Data(contentsOf: lockURL),
              let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let pidNum = value["pid"] as? NSNumber else { return false }
        return value["nonce"] as? String == nonce && pidNum.int32Value == getpid()
    }

    func acquireLock() throws {
        let lockDir = lockURL.deletingLastPathComponent()
        let ticket = lockDir.appendingPathComponent(".install-ticket-\(UUID().uuidString)")
        var payload: [String: Any] = ["nonce": nonce, "pid": getpid()]
        if let selfStart = started(getpid()) {
            payload["startedAt"] = selfStart
        }
        let encoded = try JSONSerialization.data(withJSONObject: payload)
        let fd = open(ticket.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw Failure("Could not create lock ticket") }
        defer { try? files.removeItem(at: ticket) }
        do {
            defer { close(fd) }
            let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
            try handle.write(contentsOf: encoded)
            try handle.synchronize()
        }
        for _ in 0..<2 {
            if link(ticket.path, lock) == 0 { return }
            guard errno == EEXIST else { throw Failure("Install lock failed: \(errno)") }
            var st = stat()
            guard lstat(lock, &st) == 0 else { continue }
            if !isLockHolderAlive(lock) {
                usleep(50000)
                var st2 = stat()
                if lstat(lock, &st2) == 0 && st.st_dev == st2.st_dev && st.st_ino == st2.st_ino && !isLockHolderAlive(lock) {
                    _ = unlink(lock)
                    continue
                }
            }
            throw Failure("Install locked")
        }
        throw Failure("Install locked")
    }

    func swap(_ swapped: Bool) throws {
        try valid(swapped)
        guard !running(target), !running(candidate) else { throw Failure("Bundle still in use") }
        guard ownsLock(), !files.fileExists(atPath: shipIt),
              try identity(target) == (swapped ? newID : oldID),
              try identity(candidate) == (swapped ? oldID : newID) else { throw Failure("Swap target changed") }
        guard renameatx_np(AT_FDCWD, target, AT_FDCWD, candidate, UInt32(RENAME_SWAP)) == 0 else { throw Failure("Swap failed: \(errno)") }
    }

    func launch(_ update: Bool) throws -> Bool {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        var args = ["-n", "-g", target, "--env", "ORCA_USER_DATA_PATH=\(profile)"]
        if ProcessInfo.processInfo.environment["ORCA_BACKGROUND_LAUNCH"] == "1" { args += ["--env", "ORCA_BACKGROUND_LAUNCH=1"] }
        args += ["--args", "--user-data-dir=\(profile)"]
        if update { args.append("--nipcat-update=\(nonce)") }
        task.arguments = args
        task.standardInput = FileHandle.nullDevice
        task.standardOutput = FileHandle.nullDevice
        task.standardError = FileHandle.nullDevice
        try task.run()
        let deadline = ProcessInfo.processInfo.systemUptime + 15
        while task.isRunning && ProcessInfo.processInfo.systemUptime < deadline { usleep(100000) }
        if task.isRunning {
            task.terminate()
            throw Failure("Launch unresolved")
        }
        return task.terminationStatus == 0
    }

    func healthy() -> Bool {
        guard let data = try? Data(contentsOf: ack), let value = try? JSONSerialization.jsonObject(with: data) as? [String: String] else { return false }
        return value["nonce"] == nonce && value["version"] == version && value["bundlePath"] == target
    }

    func install() throws {
        guard getuid() != 0, getppid() == pid, let start = started(pid), root.lastPathComponent.hasPrefix(".nipcat-update-"),
              root.deletingLastPathComponent().path == URL(fileURLWithPath: target).deletingLastPathComponent().path,
              candidate == root.path + "/payload/Orca.app", target.hasSuffix(".app"), profile.hasPrefix("/") else { throw Failure("Invalid plan") }
        try acquireLock()
        defer { if ownsLock() { try? files.removeItem(at: lockURL) } }
        try valid(false)
        print("READY"); fflush(stdout)
        var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
        var message = [UInt8](repeating: 0, count: 7)
        guard poll(&input, 1, 30000) == 1, read(STDIN_FILENO, &message, 7) == 7,
              message == Array("COMMIT\n".utf8) else { return }
        try record("committed")
        print("COMMITTED"); fflush(stdout)

        #if UPDATE_TEST
        let waitTimeout = 8.0
        let postExitDrain = 3.0
        let healthTimeout = 3.0
        #else
        let waitTimeout = 55.0
        let postExitDrain = 10.0
        let healthTimeout = 90.0
        #endif

        var parentExited = false
        var swapped = false
        var swapTime: UInt64 = 0
        do {
            let deadline = ProcessInfo.processInfo.systemUptime + waitTimeout
            while true {
                if let current = started(pid) {
                    if current != start { parentExited = true; break }
                } else if kill(pid, 0) != 0 && (errno == ESRCH || errno == EPERM) {
                    parentExited = true
                    break
                }
                guard ProcessInfo.processInfo.systemUptime < deadline else { throw Failure("Quit timeout") }
                usleep(150000)
            }
            let drainDeadline = max(deadline, ProcessInfo.processInfo.systemUptime + postExitDrain)
            while running(target) || running(candidate) {
                guard ProcessInfo.processInfo.systemUptime < drainDeadline else { throw Failure("Bundle still in use") }
                usleep(150000)
            }
            swapTime = nowMicros()
            try swap(false)
            swapped = true
        } catch {
            let reason = (error as? Failure)?.description ?? "Pre-swap failure"
            if !swapped && (try? identity(target)) == oldID {
                try? record("failed_before_swap", reason: reason)
                try? files.removeItem(at: root)
                if parentExited {
                    _ = try? launch(false)
                }
            } else {
                try? record("ambiguous", reason: reason)
            }
            throw error
        }

        var verified = false
        do {
            try record("swapped")
            let launched = try launch(true)
            if launched { try record("launched") }
            let finish = ProcessInfo.processInfo.systemUptime + healthTimeout
            while launched && !healthy() && ProcessInfo.processInfo.systemUptime < finish { usleep(200000) }
            if launched && healthy() {
                try valid(true)
                try record("verified")
                try? files.removeItem(at: root)
                cleanupResidualUpdateDirs(beside: target)
                verified = true
            }
        } catch {
            // Any post-swap launch/journal/verification failure falls through to rollback below.
        }

        if !verified {
            var rolledBack = false
            do {
                terminateBundleProcesses(target, since: swapTime)
                let drainDeadline = ProcessInfo.processInfo.systemUptime + 10
                while (running(target) || running(candidate)) && ProcessInfo.processInfo.systemUptime < drainDeadline {
                    usleep(100000)
                }
                try swap(true)
                rolledBack = true
                try record("rolled_back")
                guard try launch(false) else { throw Failure("Could not restart original") }
            } catch {
                if !rolledBack {
                    try? record("ambiguous", reason: (error as? Failure)?.description ?? "Transaction I/O failure")
                }
                throw error
            }
        }
    }
}

do {
    let args = CommandLine.arguments
    if args.count == 3 && args[1] == "inspect" {
        let signature = try inspect(args[2])
        print(String(decoding: try JSONEncoder().encode(signature), as: UTF8.self))
    } else if args.count == 4 && args[1] == "inspect" && args[2] == "--deep" {
        let signature = try inspect(args[3], deep: true)
        print(String(decoding: try JSONEncoder().encode(signature), as: UTF8.self))
    } else if args.count == 4 && args[1] == "key" {
        try checkKey(args[2], args[3])
    } else if args.count == 2 && args[1] == "install", let line = readLine() {
        try JSONDecoder().decode(Plan.self, from: Data(line.utf8)).install()
    } else {
        #if UPDATE_TEST
        if args.count == 3 && args[1] == "partition-check" {
            guard partitionLabelAllowsCodesign(args[2]) else { throw Failure("partition-denied") }
            exit(0)
        }
        if args.count == 4 && args[1] == "classify-pid", let targetPid = Int32(args[3]) {
            print(isBundleGuiPid(targetPid, in: args[2], uid: getuid()) ? "gui" : "allow")
            exit(0)
        }
        if args.count == 5 && args[1] == "classify-case" {
            let parsed: ProcessArgs? = args[4] == "null" ? nil : try JSONDecoder().decode(ProcessArgs.self, from: Data(args[4].utf8))
            print(isInteractiveGuiProcess(relativePath: args[3], bundlePath: args[2], args: parsed) ? "gui" : "allow")
            exit(0)
        }
        if args.count == 3 && args[1] == "parse-procargs" {
            guard let raw = hexDecode(args[2]) else { throw Failure("bad-hex") }
            if let parsed = parseProcessArgs(Array(raw)) {
                print(String(decoding: try JSONEncoder().encode(parsed), as: UTF8.self))
            } else {
                print("null")
            }
            exit(0)
        }
        #endif
        throw Failure("Invalid command")
    }
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
