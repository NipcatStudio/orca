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
    return info.pbi_start_tvsec * 1000000 + info.pbi_start_tvusec
}

func running(_ path: String) -> Bool {
    let capacity = proc_listallpids(nil, 0) + 1024
    var pids = [Int32](repeating: 0, count: Int(capacity))
    let count = proc_listallpids(&pids, capacity * 4)
    if count <= 0 || count >= capacity { return true }
    var bytes = [CChar](repeating: 0, count: 4096)
    for pid in pids.prefix(Int(count)) where pid > 0 {
        if proc_pidpath(pid, &bytes, 4096) > 0 {
            if String(cString: bytes).hasPrefix(path + "/") { return true }
        } else if let info = processInfo(pid), info.pbi_uid == getuid(), info.pbi_status != SZOMB {
            if proc_name(pid, &bytes, 4096) <= 0 || String(cString: bytes) == "Orca" { return true }
        }
    }
    return false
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
            "nonce":nonce, "version":version, "pid":getpid(), "oldID":oldID, "newID":newID, "profile":profile, "reason":reason])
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
        guard let data = try? Data(contentsOf: lockURL), let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
        return value["nonce"] as? String == nonce && value["pid"] as? Int32 == getpid()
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
        if task.isRunning { throw Failure("Launch unresolved") }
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
        let ticket = root.appendingPathComponent("ticket-\(UUID().uuidString)")
        try JSONSerialization.data(withJSONObject: ["nonce":nonce, "pid":getpid()]).write(to: ticket, options: .withoutOverwriting)
        defer { try? files.removeItem(at: ticket) }
        guard link(ticket.path, lock) == 0 else { throw Failure("Install locked") }
        defer { if ownsLock() { try? files.removeItem(at: lockURL) } }
        try valid(false)
        print("READY"); fflush(stdout)
        var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
        var message = [UInt8](repeating: 0, count: 7)
        guard poll(&input, 1, 30000) == 1, read(STDIN_FILENO, &message, 7) == 7,
              message == Array("COMMIT\n".utf8) else { return }
        try record("committed")
        print("COMMITTED"); fflush(stdout)
        do {
            let deadline = ProcessInfo.processInfo.systemUptime + 55
            while true {
                if let current = started(pid) {
                    if current != start { break }
                } else if kill(pid, 0) != 0 && errno == ESRCH { break }
                guard ProcessInfo.processInfo.systemUptime < deadline else { throw Failure("Quit timeout") }
                usleep(150000)
            }
            try swap(false)
            try record("swapped")
            let launched = try launch(true)
            if launched { try record("launched") }
            #if UPDATE_TEST
            let timeout = 3.0
            #else
            let timeout = 90.0
            #endif
            let finish = ProcessInfo.processInfo.systemUptime + timeout
            while launched && !healthy() && ProcessInfo.processInfo.systemUptime < finish { usleep(200000) }
            if launched && healthy() {
                try valid(true)
                try record("verified")
                try? files.removeItem(at: root)
            } else {
                try swap(true)
                try record("rolled_back")
                guard try launch(false) else { throw Failure("Could not restart original") }
            }
        } catch {
            try? record("ambiguous", reason: (error as? Failure)?.description ?? "Transaction I/O failure")
            throw error
        }
    }
}

do {
    let args = CommandLine.arguments
    if args.count == 3 && args[1] == "inspect" {
        let signature = try inspect(args[2])
        print(String(decoding: try JSONEncoder().encode(signature), as: UTF8.self))
    } else if args.count == 4 && args[1] == "key" {
        try checkKey(args[2], args[3])
    } else if args.count == 2 && args[1] == "install", let line = readLine() {
        try JSONDecoder().decode(Plan.self, from: Data(line.utf8)).install()
    } else { throw Failure("Invalid command") }
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
