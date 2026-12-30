import Foundation
import Security
import CryptoKit
import Darwin
import AppKit

struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ message: String) { description = message }
}

let files = FileManager.default
let flags = SecCSFlags(rawValue: 0)
#if UPDATE_TEST
let identifier = "org.nipcat.update-drill"
#else
let identifier = "com.stablyai.orca"
#endif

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

// Only interactive GUI processes must drain before APFS RENAME_SWAP;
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

func running(_ path: String, excluding requester: Instance? = nil) -> Bool {
    let capacity = proc_listallpids(nil, 0) + 1024
    var pids = [Int32](repeating: 0, count: Int(capacity))
    let count = proc_listallpids(&pids, capacity * 4)
    if count <= 0 || count >= capacity { return true }
    let selfPid = getpid()
    let uid = getuid()
    for pid in pids.prefix(Int(count)) where pid > 0 && pid != selfPid {
        if let requester, pid == getppid(), pid == requester.pid, requester.matches() { continue }
        if isBundleGuiPid(pid, in: path, uid: uid) { return true }
    }
    return false
}

let home: String = {
    #if UPDATE_TEST
    if let testHome = ProcessInfo.processInfo.environment["ORCA_UPDATE_TEST_HOME"] { return testHome }
    #endif
    return files.homeDirectoryForCurrentUser.path
}()
let coordination = home + "/Library/Application Support/orca/bundle-coordination"
let shipIt = home + "/Library/Caches/com.stablyai.orca.ShipIt"

func exists(_ path: String) throws -> Bool {
    var info = stat()
    if lstat(path, &info) == 0 { return true }
    guard errno == ENOENT else { throw Failure("Cannot check transaction path") }
    return false
}

func checkOwner(_ path: String, privateDir: Bool = false) throws {
    var info = stat()
    guard lstat(path, &info) == 0, info.st_uid == getuid(), info.st_mode & S_IFMT == S_IFDIR,
          info.st_mode & (privateDir ? 0o077 : 0o022) == 0 else { throw Failure("Unsafe transaction directory") }
}

func withWriter(_ body: () throws -> Void) throws {
    #if UPDATE_TEST
    guard ProcessInfo.processInfo.environment["ORCA_UPDATE_TEST_HOME"] == home,
          home != files.homeDirectoryForCurrentUser.path, ProcessInfo.processInfo.environment["ORCA_BACKGROUND_LAUNCH"] == "1" else { throw Failure("Missing isolated home") }
    #endif
    _ = try identity(coordination)
    try checkOwner(coordination)
    let path = coordination + "/nipcat-v2.lock"
    let descriptor = open(path, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0o600)
    guard descriptor >= 0 else { throw Failure("Cannot open writer lock") }
    defer { close(descriptor) }
    var info = stat()
    guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
          info.st_uid == getuid(), info.st_mode & 0o077 == 0 else { throw Failure("Unsafe writer lock") }
    guard flock(descriptor, LOCK_EX | LOCK_NB) == 0 else {
        if errno == EWOULDBLOCK { throw Failure("Installer busy") }
        throw Failure("Cannot acquire writer lock")
    }
    try body()
}

func syncDirectory(_ path: String) throws {
    let descriptor = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard descriptor >= 0 else { throw Failure("Cannot open directory") }
    defer { close(descriptor) }
    guard fsync(descriptor) == 0 else { throw Failure("Cannot sync directory") }
}

func publish(_ data: Data, to path: String) throws {
    let temp = path + "." + UUID().uuidString
    let descriptor = open(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard descriptor >= 0 else { throw Failure("Cannot create transaction file") }
    defer { close(descriptor); unlink(temp) }
    try FileHandle(fileDescriptor: descriptor, closeOnDealloc: false).write(contentsOf: data)
    guard fsync(descriptor) == 0, rename(temp, path) == 0 else { throw Failure("Cannot publish transaction") }
    try syncDirectory(URL(fileURLWithPath: path).deletingLastPathComponent().path)
}

func readPrivate(_ path: String) throws -> Data {
    let descriptor = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
    guard descriptor >= 0 else { throw Failure("Cannot read transaction") }
    defer { close(descriptor) }
    var info = stat()
    guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
          info.st_uid == getuid(), info.st_mode & 0o077 == 0, info.st_size <= 65536 else { throw Failure("Unsafe transaction file") }
    return FileHandle(fileDescriptor: descriptor, closeOnDealloc: false).readData(ofLength: 65537)
}

func checkNoShipIt() throws {
    let capacity = proc_listallpids(nil, 0) + 1024
    var pids = [Int32](repeating: 0, count: Int(capacity))
    let count = proc_listallpids(&pids, capacity * 4)
    guard count > 0, count < capacity else { throw Failure("Cannot check ShipIt") }
    var name = [CChar](repeating: 0, count: 256)
    for pid in pids.prefix(Int(count)) where pid > 0 {
        if proc_name(pid, &name, 256) > 0 && String(cString: name) == "ShipIt" {
            guard let args = readProcessArgs(pid), !args.argv.contains("com.stablyai.orca.ShipIt") else { throw Failure("ShipIt active") }
        }
    }
}

func removeOwnedFile(_ path: String, validate: (Int32, off_t) throws -> Void = { _, _ in }) throws {
    let descriptor = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
    guard descriptor >= 0 else { throw Failure("Unreadable cleanup file") }
    defer { close(descriptor) }
    var info = stat(), current = stat()
    guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
          info.st_mode & 0o400 != 0, info.st_nlink == 1, info.st_uid == getuid() else { throw Failure("Unsafe cleanup file") }
    try validate(descriptor, info.st_size)
    guard lstat(path, &current) == 0, current.st_dev == info.st_dev, current.st_ino == info.st_ino,
          current.st_ctimespec.tv_sec == info.st_ctimespec.tv_sec, current.st_ctimespec.tv_nsec == info.st_ctimespec.tv_nsec,
          unlink(path) == 0 else { throw Failure("Cleanup file changed") }
}

func checkLegacy() throws {
    struct Holder: Decodable { let pid: Int32 }
    func requireDead(_ pid: Int32) throws {
        guard pid > 0, kill(pid, 0) == -1, errno == ESRCH else { throw Failure("Legacy installer active") }
    }
    let owners = coordination + "/shipit-staging-owners"
    let lock = coordination + "/install.lock"
    func ownerNames() throws -> [String] {
        guard try exists(owners) else { return [] }
        _ = try identity(owners)
        try checkOwner(owners)
        return try files.contentsOfDirectory(atPath: owners)
    }
    func requireIdle() throws {
        try checkNoShipIt()
        guard try !exists(lock), try ownerNames().isEmpty else { throw Failure("Legacy installer active") }
    }
    try checkNoShipIt()
    if try exists(lock) {
        try removeOwnedFile(lock) { descriptor, size in
            guard size > 0, size <= 65536 else { throw Failure("Invalid legacy lock") }
            let data = try FileHandle(fileDescriptor: descriptor, closeOnDealloc: false).read(upToCount: 65537)
            guard let data, data.count == size else { throw Failure("Incomplete legacy lock") }
            try requireDead(JSONDecoder().decode(Holder.self, from: data).pid)
        }
    }
    for name in try ownerNames() {
        guard let pid = Int32(name), String(pid) == name else { throw Failure("Invalid ShipIt owner") }
        try removeOwnedFile(owners + "/" + name) { _, _ in try requireDead(pid) }
    }
    if try exists(shipIt) {
        _ = try identity(shipIt)
        try checkOwner(shipIt)
        let plist = shipIt + "/ShipItState.plist"
        if try exists(plist) { try removeOwnedFile(plist) { _, _ in try requireIdle() } }
        guard try !exists(plist) else { throw Failure("ShipIt state changed") }
    }
    try requireIdle()
}

func receivedCommit(_ txid: String) -> Bool {
    let deadline = ProcessInfo.processInfo.systemUptime + 30
    let expected = Array("COMMIT \(txid)\n".utf8)
    var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
    var bytes = [UInt8](repeating: 0, count: expected.count)
    var offset = 0
    while offset < expected.count {
        let remaining = deadline - ProcessInfo.processInfo.systemUptime
        guard remaining > 0 else { return false }
        let ready = poll(&input, 1, Int32(ceil(remaining * 1000)))
        if ready < 0 && errno == EINTR { continue }
        guard ready == 1 else { return false }
        let count = bytes.withUnsafeMutableBytes { buffer in
            read(STDIN_FILENO, buffer.baseAddress!.advanced(by: offset), buffer.count - offset)
        }
        if count < 0 && errno == EINTR { continue }
        guard count > 0 else { return false }
        offset += count
    }
    return bytes == expected
}

func journalPath(_ target: String) throws -> String {
    let url = URL(fileURLWithPath: target)
    let parentID = try identity(url.deletingLastPathComponent().path)
    return coordination + "/nipcat-v2-" + parentID + "-" + url.lastPathComponent + ".json"
}

enum Phase: String, Codable {
    case prepared, swap_intent, trial, accepted, rollback_intent, done, rolled_back, manual
}

struct Plan: Codable {
    let schema: Int
    let txid, target, candidate, profile, version, nonce, parentID, rootID, payloadID, oldID, newID, oldHash, newHash, fingerprint: String
    let pid: Int32
    var parent: String { URL(fileURLWithPath: target).deletingLastPathComponent().path }
    var payload: String { URL(fileURLWithPath: candidate).deletingLastPathComponent().path }
    var root: String { URL(fileURLWithPath: payload).deletingLastPathComponent().path }
    var marker: String { root + "/transaction-id" }
    var ack: String { root + "/health.json" }

    func validateRoot() throws {
        let url = URL(fileURLWithPath: root)
        guard schema == 2, UUID(uuidString: txid) != nil, UUID(uuidString: nonce) != nil,
              url.lastPathComponent.hasPrefix(".nipcat-update-"), url.deletingLastPathComponent().path == parent,
              candidate == root + "/payload/Orca.app", target.hasSuffix(".app"), profile.hasPrefix("/"),
              try identity(parent) == parentID, try identity(root) == rootID,
              oldID != newID, oldID.split(separator: ":").first == newID.split(separator: ":").first else { throw Failure("Invalid transaction root") }
        try checkOwner(root, privateDir: true)
    }

    func validateLayout(swapped: Bool, claimed: Bool = true) throws {
        try validateRoot()
        if claimed, try readPrivate(marker) != Data(txid.utf8) { throw Failure("Transaction owner changed") }
        guard try identity(payload) == payloadID,
              try identity(target) == (swapped ? newID : oldID),
              try identity(candidate) == (swapped ? oldID : newID) else { throw Failure("Bundle identity changed") }
    }

    func verify(swapped: Bool, reverse: Bool, claimed: Bool = true) throws {
        try validateLayout(swapped: swapped, claimed: claimed)
        let original = try inspect(swapped ? candidate : target, deep: true)
        guard !original.native, original.cdhash == oldHash, original.fingerprint == fingerprint else { throw Failure("Original changed") }
        if !reverse {
            let replacement = try inspect(swapped ? target : candidate, deep: true)
            guard !replacement.native, replacement.cdhash == newHash, replacement.fingerprint == fingerprint else { throw Failure("Replacement changed") }
        }
    }

    func swap(reverse: Bool, requester: Instance? = nil) throws {
        try verify(swapped: reverse, reverse: reverse)
        try checkLegacy()
        guard !running(target, excluding: requester), !running(candidate) else { throw Failure("Bundle still in use") }
        try validateLayout(swapped: reverse)
        guard renameatx_np(AT_FDCWD, target, AT_FDCWD, candidate, UInt32(RENAME_SWAP)) == 0 else { throw Failure("Swap failed: \(errno)") }
        try syncDirectory(parent)
        try syncDirectory(payload)
    }

    func launch(trial: Bool) throws -> Instance {
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = false
        configuration.createsNewApplicationInstance = true
        configuration.promptsUserIfNeeded = false
        var args = ["--user-data-dir=\(profile)"]
        #if UPDATE_TEST
        args.append("--use-mock-keychain")
        #endif
        if trial { args.append("--nipcat-update=\(txid):\(nonce)") }
        configuration.arguments = args
        var environment = ["ORCA_USER_DATA_PATH": profile]
        #if UPDATE_TEST
        environment["HOME"] = home
        environment["TMPDIR"] = home
        #endif
        if ProcessInfo.processInfo.environment["ORCA_BACKGROUND_LAUNCH"] == "1" {
            environment["ORCA_BACKGROUND_LAUNCH"] = "1"
            configuration.hides = true
        }
        configuration.environment = environment
        let result = LaunchResult()
        NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: target), configuration: configuration) { app, _ in
            result.resolve(app)
        }
        let deadline = ProcessInfo.processInfo.systemUptime + 20
        while !result.snapshot.finished && ProcessInfo.processInfo.systemUptime < deadline {
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
        }
        let executable = target + "/Contents/MacOS/Orca"
        let outcome = result.snapshot
        guard outcome.finished else { throw Failure("Launch unresolved") }
        guard let application = outcome.application, !application.isTerminated,
              application.bundleURL?.path == target, application.executableURL?.path == executable,
              let start = started(application.processIdentifier) else { throw Failure("Launch failed") }
        let instance = Instance(pid: application.processIdentifier, start: start, executable: executable)
        guard instance.matches(), try identity(target) == (trial ? newID : oldID) else { throw Failure("Launch identity changed") }
        return instance
    }

    func cleanup() throws {
        guard try identity(parent) == parentID, try identity(target) == newID else { throw Failure("Changed target") }
        if try !exists(root) { return }
        try validateRoot()
        guard try readPrivate(marker) == Data(txid.utf8) else { throw Failure("Changed cleanup owner") }
        let active = try inspect(target, deep: true)
        guard !active.native, active.cdhash == newHash, active.fingerprint == fingerprint else { throw Failure("Replacement changed") }
        if try exists(payload) {
            guard try identity(payload) == payloadID else { throw Failure("Changed payload") }
            if try exists(candidate) {
                guard !running(candidate) else { throw Failure("Original still in use") }
                try validateLayout(swapped: true)
                try files.removeItem(atPath: candidate)
            }
            guard rmdir(payload) == 0 else { throw Failure("Payload not empty") }
        }
        try validateRoot()
        guard try identity(target) == newID, try readPrivate(marker) == Data(txid.utf8) else { throw Failure("Cleanup owner changed") }
        if try exists(ack) { try removeOwnedFile(ack) }
        for name in try files.contentsOfDirectory(atPath: root) where name.hasPrefix("installer-") {
            let suffix = String(name.dropFirst("installer-".count))
            guard UUID(uuidString: suffix)?.uuidString == suffix.uppercased() else { throw Failure("Unknown installer") }
            try removeOwnedFile(root + "/" + name)
        }
        guard try files.contentsOfDirectory(atPath: root) == ["transaction-id"],
              try readPrivate(marker) == Data(txid.utf8), unlink(marker) == 0, rmdir(root) == 0 else { throw Failure("Staging not empty") }
        try syncDirectory(parent)
    }
}

final class LaunchResult: @unchecked Sendable {
    private let lock = NSLock()
    private var value: (finished: Bool, application: NSRunningApplication?) = (false, nil)

    func resolve(_ application: NSRunningApplication?) {
        lock.lock()
        defer { lock.unlock() }
        value = (true, application)
    }

    var snapshot: (finished: Bool, application: NSRunningApplication?) {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

struct Instance: Codable, Equatable {
    let pid: Int32
    let start: UInt64
    let executable: String

    func matches() -> Bool {
        var bytes = [CChar](repeating: 0, count: 4096)
        guard pid > 0, let info = processInfo(pid), info.pbi_uid == getuid(), info.pbi_status != SZOMB,
              proc_pidpath(pid, &bytes, 4096) > 0, String(cString: bytes) == executable else { return false }
        return started(pid) == start
    }

    func stopHungTrial(_ plan: Plan) throws {
        for action in [SIGTERM, SIGKILL] {
            guard matches() else { return }
            try plan.validateLayout(swapped: true)
            guard pid > 1, pid != getppid(), executable == plan.target + "/Contents/MacOS/Orca",
                  let args = readProcessArgs(pid), args.argv.contains("--nipcat-update=\(plan.txid):\(plan.nonce)"),
                  args.argv.contains("--user-data-dir=\(plan.profile)") else { throw Failure("Unproven trial process") }
            guard matches() else { return }
            guard kill(pid, action) == 0 || errno == ESRCH else { throw Failure("Cannot stop trial") }
            let deadline = ProcessInfo.processInfo.systemUptime + 2
            while matches() && ProcessInfo.processInfo.systemUptime < deadline { usleep(100000) }
        }
        guard !matches() else { throw Failure("Trial still running") }
    }
}

struct Health: Codable, Equatable {
    let schema: Int
    let txid, nonce, profile, target, newID, version: String
    let instance: Instance
}

struct Journal: Codable {
    let plan: Plan
    var state: Phase
    var writerPID = getpid()
    var writerStart = started(getpid())
    var cleanupPending = false
    var reason = ""
    var instance: Instance?

    mutating func finishAccepted() throws {
        guard state == .accepted || (state == .done && cleanupPending) else { return }
        if state == .accepted {
            try syncDirectory(coordination)
            try record(.done)
        }
        do { try plan.cleanup() } catch {
            try record(.done, "cleanup_pending")
            return
        }
        cleanupPending = false
        try record(.done)
    }

    mutating func runTrial() throws {
        try record(.trial)
        let launched: Instance
        do { launched = try plan.launch(trial: true) }
        catch let failure as Failure where failure.description == "Launch unresolved" {
            try record(.manual, failure.description)
            throw failure
        }
        instance = launched
        try record(.trial)
        let expected = Health(schema: 2, txid: plan.txid, nonce: plan.nonce, profile: plan.profile, target: plan.target,
                              newID: plan.newID, version: plan.version, instance: launched)
        #if UPDATE_TEST
        let timeout = 5.0
        #else
        let timeout = 90.0
        #endif
        let deadline = ProcessInfo.processInfo.systemUptime + timeout
        while ProcessInfo.processInfo.systemUptime < deadline && launched.matches() {
            if try exists(plan.ack) {
                guard try JSONDecoder().decode(Health.self, from: readPrivate(plan.ack)) == expected else { throw Failure("Wrong health proof") }
                try plan.verify(swapped: true, reverse: false)
                try plan.validateLayout(swapped: true)
                guard launched.matches(), try JSONDecoder().decode(Health.self, from: readPrivate(plan.ack)) == expected else { throw Failure("Trial ended") }
                cleanupPending = true
                try record(.accepted)
                try finishAccepted()
                return
            }
            usleep(100000)
        }
        throw Failure("Trial failed")
    }

    static func load(_ target: String, txid: String? = nil) throws -> Journal {
        let record = try JSONDecoder().decode(Journal.self, from: readPrivate(journalPath(target)))
        guard record.plan.schema == 2, record.plan.target == target,
              record.plan.parentID == (try identity(record.plan.parent)),
              txid == nil || record.plan.txid == txid else { throw Failure("Wrong transaction") }
        return record
    }

    mutating func record(_ phase: Phase, _ detail: String = "") throws {
        guard try identity(plan.parent) == plan.parentID else { throw Failure("Parent changed") }
        state = phase
        reason = detail
        writerPID = getpid()
        writerStart = started(writerPID)
        try publish(JSONEncoder().encode(self), to: journalPath(plan.target))
        #if UPDATE_TEST
        if ProcessInfo.processInfo.environment["ORCA_UPDATE_TEST_CRASH_AT"] == phase.rawValue { _exit(86) }
        #endif
    }

    mutating func replay(requester: Instance? = nil) throws {
        switch state {
        case .rolled_back, .manual: return
        case .done, .accepted: try finishAccepted(); return
        case .prepared, .swap_intent, .trial, .rollback_intent: break
        }
        do {
            let current = try identity(plan.target)
            if current == plan.oldID {
                try plan.verify(swapped: false, reverse: true, claimed: state != .prepared)
                guard state != .trial else { throw Failure("Unexpected layout") }
                if state == .rollback_intent { try record(.rolled_back) }
                else { try record(.done, "aborted_before_swap") }
                return
            }
            guard state != .prepared, current == plan.newID else { throw Failure("Unknown layout") }
            try plan.verify(swapped: true, reverse: true)
            try record(.rollback_intent)
            let deadline = ProcessInfo.processInfo.systemUptime + 10
            while ProcessInfo.processInfo.systemUptime < deadline &&
                    (instance?.matches() == true || running(plan.target, excluding: requester) || running(plan.candidate)) { usleep(100000) }
            try instance?.stopHungTrial(plan)
            let drain = ProcessInfo.processInfo.systemUptime + 5
            while running(plan.target, excluding: requester) && ProcessInfo.processInfo.systemUptime < drain { usleep(100000) }
            try plan.swap(reverse: true, requester: requester)
            try record(.rolled_back)
        } catch {
            try record(.manual, (error as? Failure)?.description ?? "Replay failed")
            throw error
        }
    }

    mutating func install() throws {
        guard getppid() == plan.pid, let start = started(plan.pid), realpathString(plan.profile) == plan.profile else { throw Failure("Invalid parent") }
        try checkLegacy()
        try plan.validateRoot()
        if try exists(journalPath(plan.target)) {
            let previous = try Journal.load(plan.target)
            guard (previous.state == .done && !previous.cleanupPending) || (previous.state == .rolled_back && previous.plan.version != plan.version),
                  previous.plan.txid != plan.txid else { throw Failure("Previous update needs recovery") }
        }
        guard try !exists(plan.marker), try !exists(plan.ack) else { throw Failure("Staging already claimed") }
        try plan.verify(swapped: false, reverse: false, claimed: false)
        try record(.prepared)
        print("READY \(plan.txid)"); fflush(stdout)
        guard receivedCommit(plan.txid) else {
            try record(.done, "cancelled")
            return
        }
        try checkLegacy()
        try plan.validateLayout(swapped: false, claimed: false)
        try publish(Data(plan.txid.utf8), to: plan.marker)
        try record(.swap_intent)
        print("ACCEPTED \(plan.txid)"); fflush(stdout)
        #if UPDATE_TEST
        let waitTimeout = 8.0
        #else
        let waitTimeout = 55.0
        #endif
        let deadline = ProcessInfo.processInfo.systemUptime + waitTimeout
        while true {
            if let current = started(plan.pid) {
                if current != start { break }
            } else if kill(plan.pid, 0) != 0 && errno == ESRCH { break }
            guard ProcessInfo.processInfo.systemUptime < deadline else { throw Failure("Quit timeout") }
            usleep(100000)
        }
        let drain = ProcessInfo.processInfo.systemUptime + 10
        while running(plan.target) || running(plan.candidate) {
            guard ProcessInfo.processInfo.systemUptime < drain else { throw Failure("Drain timeout") }
            usleep(100000)
        }
        try plan.swap(reverse: false)
        #if UPDATE_TEST
        if ProcessInfo.processInfo.environment["ORCA_UPDATE_TEST_CRASH_AT"] == "after_swap" { _exit(86) }
        #endif
        try runTrial()
    }
}

func runInstall(_ plan: Plan) throws {
    try withWriter {
        var record = Journal(plan: plan, state: .prepared)
        do { try record.install() }
        catch {
            if var persisted = try? Journal.load(plan.target, txid: plan.txid) {
                try persisted.replay()
                if persisted.state == .rolled_back || (persisted.reason == "aborted_before_swap" && getppid() != plan.pid) {
                    if !running(plan.target) { _ = try? plan.launch(trial: false) }
                }
            }
            throw error
        }
    }
}

do {
    let args = CommandLine.arguments
    if args.count == 2 && args[1] == "protocol" {
        print("2")
    } else if args.count == 3 && args[1] == "inspect" {
        let signature = try inspect(args[2])
        print(String(decoding: try JSONEncoder().encode(signature), as: UTF8.self))
    } else if args.count == 4 && args[1] == "inspect" && args[2] == "--deep" {
        let signature = try inspect(args[3], deep: true)
        print(String(decoding: try JSONEncoder().encode(signature), as: UTF8.self))
    } else if args.count == 4 && args[1] == "key" {
        try checkKey(args[2], args[3])
    } else if args.count == 2 && args[1] == "install", getuid() != 0, let line = readLine() {
        signal(SIGPIPE, SIG_IGN)
        try runInstall(JSONDecoder().decode(Plan.self, from: Data(line.utf8)))
    } else if args.count == 4 && ["query", "recover"].contains(args[1]), getuid() != 0 {
        if args[1] == "recover" {
            try withWriter {
                var record = try Journal.load(args[2], txid: args[3])
                var requester: Instance?
                let parent = getppid()
                if ProcessInfo.processInfo.environment["ORCA_UPDATE_PREFLIGHT"] == "1", let start = started(parent) {
                    let caller = Instance(pid: parent, start: start, executable: record.plan.target + "/Contents/MacOS/Orca")
                    guard caller.matches(), record.instance?.pid != parent || record.instance?.start != start else { throw Failure("Invalid preflight caller") }
                    requester = caller
                }
                try record.replay(requester: requester)
            }
        }
        print(try Journal.load(args[2], txid: args[3]).state.rawValue)
    } else {
        #if UPDATE_TEST
        if args.count >= 2 && args[1] == "hang", let start = started(getpid()) {
            signal(SIGTERM, SIG_IGN)
            print(start); fflush(stdout)
            sleep(45)
            exit(0)
        }
        if args.count == 2 && args[1] == "legacy-idle" {
            try withWriter { try checkLegacy() }
            exit(0)
        }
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
    exit((error as? Failure)?.description == "Installer busy" ? 75 : 1)
}
