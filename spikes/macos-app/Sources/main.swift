// CYPACK-1682 spike: minimal macOS host for a Bun-compiled Cyrus runtime.
//
// Disposable proof of concept. Not production code.
//
// Lifecycle (Connor's decision): the menu-bar app owns exactly one runtime,
// whether started manually or at sign-in via "Launch Cyrus at Login"
// (SMAppService.mainApp). Closing the window leaves app and runtime running;
// Quit Cyrus stops both. There is no standalone launchd runtime; a legacy
// prototype launch-agent registration is removed on launch.
//
// Runtime status is truthful: the runtime writes `<home>/runtime.json` and only
// marks it `ready` after startup (server listening and, when configured, the
// tunnel connected). Spawning a process is only `starting`.
//
// Bundle layout (built by spikes/macos-app/build-app.sh):
//   Contents/MacOS/CyrusDevice                 (this binary)
//   Contents/Resources/runtime/cyrus           (bun --compile binary)
//   Contents/Resources/runtime/cyrus-assets/   (prompts, skills plugin)
//   Contents/Resources/runtime/bin/cloudflared
//   Contents/Resources/runtime/bin/claude      (optional; else ~/.local/bin/claude)
//   Contents/Library/LaunchAgents/com.atcyrus.device.runtime.plist
//       (inert; kept only so the legacy registration can be unregistered)

import AppKit
import Darwin
import Foundation
import ServiceManagement

// MARK: - Runtime layout and environment

struct RuntimeLayout {
	let runtimeDir: URL
	var cyrusBinary: URL { runtimeDir.appendingPathComponent("cyrus") }
	var assetsDir: URL { runtimeDir.appendingPathComponent("cyrus-assets") }
	var binDir: URL { runtimeDir.appendingPathComponent("bin") }

	static func current() -> RuntimeLayout {
		let resources = Bundle.main.resourceURL ?? URL(fileURLWithPath: CommandLine.arguments[0])
			.deletingLastPathComponent()
		return RuntimeLayout(runtimeDir: resources.appendingPathComponent("runtime"))
	}

	/// The selected Hosted environment's own Cyrus home, under the app's base
	/// (`~/Library/Application Support/Cyrus`), never the npm CLI's ~/.cyrus,
	/// so the app can't pick up a CLI pairing by accident.
	/// `CYRUS_DEVICE_HOME` overrides the base for isolated testing.
	static var cyrusHome: String { HostedEnvironment.current.cyrusHome }

	static var logURL: URL {
		let dir = ProcessInfo.processInfo.environment["CYRUS_DEVICE_LOG_DIR"].map { URL(fileURLWithPath: $0) }
			?? FileManager.default.homeDirectoryForCurrentUser
			.appendingPathComponent("Library/Logs/CyrusDevice", isDirectory: true)
		try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
		return dir.appendingPathComponent("runtime-\(HostedEnvironment.current.id).log")
	}

	/// Locate a Claude Code executable: bundled first, then common install paths.
	func claudeExecutable() -> String? {
		let home = NSHomeDirectory()
		let candidates = [
			binDir.appendingPathComponent("claude").path,
			"\(home)/.local/bin/claude",
			"/opt/homebrew/bin/claude",
			"/usr/local/bin/claude",
		]
		return candidates.first { FileManager.default.isExecutableFile(atPath: $0) }
	}

	/// Apps launched from Finder or at login get PATH=/usr/bin:/bin:/usr/sbin:/sbin.
	/// Git, gh and optional agent CLIs live elsewhere, so prepend the usual places.
	func environment(extra: [String: String] = [:]) -> [String: String] {
		var env = ProcessInfo.processInfo.environment
		let home = NSHomeDirectory()
		let pathPrefix = [
			binDir.path, "\(home)/.local/bin", "/opt/homebrew/bin", "/usr/local/bin",
		]
		let existing = env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
		env["PATH"] = (pathPrefix + [existing]).joined(separator: ":")
		env["CYRUS_RUNTIME_ASSETS_DIR"] = assetsDir.path
		env["CLOUDFLARED_BIN"] = binDir.appendingPathComponent("cloudflared").path
		if let claude = claudeExecutable() { env["CYRUS_CLAUDE_CODE_EXECUTABLE"] = claude }
		env["CYRUS_DEVICE_HOST"] = "macos-app"
		// Linking and the runtime always use the selected Hosted, never an
		// inherited value. (The home's .env, written at linking, matches it.)
		env["CYRUS_APP_URL"] = HostedEnvironment.current.appURL.absoluteString
		// Git auth via the binary's own `__git-credential`, scoped to Git that
		// Cyrus launches; never rewrites ~/.gitconfig, never needs Node.
		env["CYRUS_GIT_CREDENTIAL_HELPER"] = env["CYRUS_GIT_CREDENTIAL_HELPER"] ?? "scoped"
		env.removeValue(forKey: "CYRUS_AUTH_KEY")
		env.removeValue(forKey: "CYRUS_DEVICE_TEST_LINK_KEY")
		for (k, v) in extra { env[k] = v }
		return env
	}

	func arguments(_ command: [String]) -> [String] {
		[cyrusBinary.path, "--cyrus-home", RuntimeLayout.cyrusHome] + command
	}
}

func log(_ message: String) {
	let line = "[CyrusDevice \(ISO8601DateFormatter().string(from: Date()))] \(message)\n"
	FileHandle.standardError.write(line.data(using: .utf8)!)
	if let h = try? FileHandle(forWritingTo: RuntimeLayout.logURL) {
		h.seekToEndOfFile(); h.write(line.data(using: .utf8)!); try? h.close()
	} else {
		try? line.write(to: RuntimeLayout.logURL, atomically: false, encoding: .utf8)
	}
}

/// Exit code the runtime uses when another live runtime owns the home.
let exitAlreadyRunning: Int32 = 75
/// Exit code when the server port is held by another process (checked before
/// any tunnel starts).
let exitPortInUse: Int32 = 73
/// Exit code when Hosted confirmed this pairing is revoked (pairing.json).
let exitPairingRevoked: Int32 = 77

/// Who is listening on a TCP port, for an actionable message ("Port 3456 is
/// used by node (pid 123)").
func portOwner(_ port: String) -> (name: String, pid: pid_t)? {
	let p = Process()
	p.executableURL = URL(fileURLWithPath: "/usr/sbin/lsof")
	p.arguments = ["-nP", "-iTCP:\(port)", "-sTCP:LISTEN", "-Fpc"]
	let out = Pipe(); p.standardOutput = out; p.standardError = FileHandle.nullDevice
	guard (try? p.run()) != nil else { return nil }
	p.waitUntilExit()
	let lines = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self).split(separator: "\n")
	guard let pidText = lines.first(where: { $0.hasPrefix("p") })?.dropFirst(), let pid = pid_t(pidText),
		let cmd = lines.first(where: { $0.hasPrefix("c") })?.dropFirst() else { return nil }
	return (String(cmd), pid)
}

// MARK: - Duplicate runtime / connector guard

/// Finds other Cyrus runtimes for this user, including older CLIs that do not
/// write `runtime.json`, and decides whether starting ours would duplicate a
/// connector. It cannot see other users' processes or other Macs; same-team
/// connectors elsewhere can only be detected by Hosted (Cloudflare's tunnel
/// connections API).
enum DuplicateGuard {
	struct Runtime { let pid: pid_t; let home: String; let summary: String }

	/// Real argv for a process (KERN_PROCARGS2), so paths with spaces survive.
	static func arguments(of pid: pid_t) -> [String]? {
		var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
		var size = 0
		guard sysctl(&mib, 3, nil, &size, nil, 0) == 0, size > 0 else { return nil }
		var buffer = [UInt8](repeating: 0, count: size)
		guard sysctl(&mib, 3, &buffer, &size, nil, 0) == 0, size > 4 else { return nil }
		let argc = buffer.withUnsafeBytes { $0.load(as: Int32.self) }
		var i = 4
		while i < size, buffer[i] != 0 { i += 1 } // executable path
		while i < size, buffer[i] == 0 { i += 1 } // padding
		var args: [String] = []
		while args.count < argc, i < size {
			let start = i
			while i < size, buffer[i] != 0 { i += 1 }
			args.append(String(decoding: buffer[start..<i], as: UTF8.self))
			i += 1
		}
		return args
	}

	static func userPids() -> [pid_t] {
		var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_UID, Int32(getuid())]
		var size = 0
		guard sysctl(&mib, 4, nil, &size, nil, 0) == 0 else { return [] }
		let count = size / MemoryLayout<kinfo_proc>.stride
		var procs = [kinfo_proc](repeating: kinfo_proc(), count: count)
		guard sysctl(&mib, 4, &procs, &size, nil, 0) == 0 else { return [] }
		return procs.prefix(size / MemoryLayout<kinfo_proc>.stride).map { $0.kp_proc.p_pid }
	}

	/// A long-running Cyrus runtime (compiled or npm), not a short subcommand.
	static func runtimeHome(argv: [String]) -> String? {
		guard let first = argv.first else { return nil }
		let compiled = (first as NSString).lastPathComponent == "cyrus"
		let npm = argv.contains { $0.hasSuffix("cyrus-ai/dist/src/app.js") || $0.hasSuffix("/bin/cyrus") }
		guard compiled || npm else { return nil }
		// pm2/process.title rewrites collapse argv into one joined string plus
		// empty strings (observed on a production CLI), so ignore empties.
		let commands = argv.filter { !$0.isEmpty && !$0.hasPrefix("-") }
		if argv.contains(where: { $0.hasPrefix("__") }) { return nil }
		let runs = commands.contains("start") || commands.contains("auth")
			|| (npm && commands.count <= 2) // `cyrus` with no command = start
		guard runs else { return nil }
		if let i = argv.firstIndex(of: "--cyrus-home"), i + 1 < argv.count { return argv[i + 1] }
		return (NSHomeDirectory() as NSString).appendingPathComponent(".cyrus")
	}

	static func otherRuntimes(excluding: Set<pid_t>) -> [Runtime] {
		userPids().compactMap { pid in
			guard pid != getpid(), !excluding.contains(pid), let argv = arguments(of: pid),
				let home = runtimeHome(argv: argv) else { return nil }
			let summary = ((argv.first ?? "") as NSString).lastPathComponent == "cyrus" && !argv.contains(where: { $0.hasSuffix("app.js") })
				? "Cyrus app runtime" : "Cyrus from Terminal (npm)"
			return Runtime(pid: pid, home: home, summary: summary)
		}
	}

	static func tunnelToken(home: String) -> String? {
		guard let env = try? String(contentsOfFile: (home as NSString).appendingPathComponent(".env"), encoding: .utf8)
		else { return nil }
		return env.split(separator: "\n").lazy
			.map { $0.trimmingCharacters(in: .whitespaces) }
			.first { $0.hasPrefix("CLOUDFLARE_TOKEN=") }
			.map { String($0.dropFirst("CLOUDFLARE_TOKEN=".count)) }
			.flatMap { $0.isEmpty ? nil : $0 }
	}

	static func canonical(_ path: String) -> String {
		URL(fileURLWithPath: (path as NSString).expandingTildeInPath).resolvingSymlinksInPath().path
	}

	/// Why starting a runtime for `home` would duplicate one, if it would.
	static func conflict(home: String, excluding: Set<pid_t> = []) -> String? {
		let ours = tunnelToken(home: home)
		for other in otherRuntimes(excluding: excluding) {
			if canonical(other.home) == canonical(home) {
				return "Cyrus is already running for this Mac (\(other.summary), pid \(other.pid))."
			}
			if let ours, tunnelToken(home: other.home) == ours {
				return "This team’s connection is already running in \(other.summary) (pid \(other.pid)). Stop it first."
			}
		}
		return nil
	}
}

// MARK: - Swift-owned child process supervisor

final class RuntimeSupervisor {
	enum State: Equatable {
		case stopped
		/// Process spawned; startup not finished.
		case starting(pid: pid_t)
		/// Runtime reported `ready` in runtime.json.
		case ready(pid: pid_t)
		case restarting(attempt: Int, reason: String)
		/// Not started: another runtime would be duplicated. Not retried.
		case blocked(String)
		/// Gave up after repeated failures.
		case failed(String)
	}

	enum LinkOutcome { case linked, failed(reason: String) }

	private let layout: RuntimeLayout
	private var pid: pid_t = 0
	private var exitSource: DispatchSourceProcess?
	/// Dispatch timer (not a run-loop Timer) so readiness is observed in both
	/// the app and the headless host, which runs `dispatchMain()`.
	private var readinessPoll: DispatchSourceTimer?
	private var wantRunning = false
	private var attempts = 0
	private var startedAt = Date()
	private var logOffset: UInt64 = 0
	private let maxAttempts = 5
	private var linkPid: pid_t = 0
	private var linkExitSource: DispatchSourceProcess?
	var onStateChange: ((State) -> Void)?
	private(set) var state: State = .stopped {
		didSet { if state != oldValue { log("state: \(state)"); onStateChange?(state) } }
	}

	init(layout: RuntimeLayout) { self.layout = layout }

	static var envURL: URL { URL(fileURLWithPath: RuntimeLayout.cyrusHome).appendingPathComponent(".env") }
	static var stateURL: URL { URL(fileURLWithPath: RuntimeLayout.cyrusHome).appendingPathComponent("runtime.json") }

	/// Whether this Mac holds pairing credentials (pairing, not runtime status).
	static var isLinked: Bool {
		(try? String(contentsOf: envURL, encoding: .utf8))?.contains("CYRUS_API_KEY=") ?? false
	}

	var childPid: pid_t { pid }

	// MARK: Spawning

	private static func logSize() -> UInt64 {
		(try? FileManager.default.attributesOfItem(atPath: RuntimeLayout.logURL.path)[.size] as? UInt64) ?? 0
	}

	private func spawn(_ command: [String], extraEnv: [String: String] = [:],
		onExit: @escaping (pid_t, Int32) -> Void) -> (pid_t, DispatchSourceProcess)? {
		let args = layout.arguments(command)
		let env = layout.environment(extra: extraEnv).map { "\($0.key)=\($0.value)" }
		let logPath = RuntimeLayout.logURL.path

		var fileActions: posix_spawn_file_actions_t? = nil
		posix_spawn_file_actions_init(&fileActions)
		posix_spawn_file_actions_addopen(&fileActions, 1, logPath, O_WRONLY | O_CREAT | O_APPEND, 0o600)
		posix_spawn_file_actions_adddup2(&fileActions, 1, 2)
		posix_spawn_file_actions_addopen(&fileActions, 0, "/dev/null", O_RDONLY, 0)
		var attrs: posix_spawnattr_t? = nil
		posix_spawnattr_init(&attrs)
		// New process group so stop() also reaches cloudflared and agent children.
		// Reset signal dispositions and mask: ignored dispositions are inherited
		// across exec, which made the runtime deaf to SIGTERM in an earlier build.
		var defaults = sigset_t(); sigfillset(&defaults)
		var emptyMask = sigset_t(); sigemptyset(&emptyMask)
		posix_spawnattr_setsigdefault(&attrs, &defaults)
		posix_spawnattr_setsigmask(&attrs, &emptyMask)
		posix_spawnattr_setflags(&attrs, Int16(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK))
		posix_spawnattr_setpgroup(&attrs, 0)

		var child: pid_t = 0
		let cArgs = args.map { strdup($0) } + [nil]
		let cEnv = env.map { strdup($0) } + [nil]
		let rc = posix_spawn(&child, args[0], &fileActions, &attrs, cArgs, cEnv)
		cArgs.forEach { free($0) }; cEnv.forEach { free($0) }
		posix_spawn_file_actions_destroy(&fileActions); posix_spawnattr_destroy(&attrs)
		guard rc == 0 else {
			log("spawn failed: \(String(cString: strerror(rc)))")
			return nil
		}
		log("spawned pid=\(child) command=\(command.first ?? "")")
		let source = DispatchSource.makeProcessSource(identifier: child, eventMask: .exit, queue: .main)
		source.setEventHandler {
			var status: Int32 = 0
			waitpid(child, &status, 0)
			// Clean up anything left in the group (cloudflared, claude).
			kill(-child, SIGTERM)
			let code: Int32 = (status & 0x7f) == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f)
			log("pid=\(child) exited code=\(code)")
			source.cancel()
			onExit(child, code)
		}
		source.resume()
		return (child, source)
	}

	/// Last `[ERROR]` line the runtime logged since `offset`, for truthful reasons.
	private static func lastError(since offset: UInt64) -> String? {
		guard let h = try? FileHandle(forReadingFrom: RuntimeLayout.logURL) else { return nil }
		defer { try? h.close() }
		try? h.seek(toOffset: offset)
		let text = String(decoding: h.readDataToEndOfFile(), as: UTF8.self)
		guard let line = text.split(separator: "\n").last(where: { $0.contains("[ERROR]") }) else { return nil }
		var message = String(line)
		if let r = message.range(of: "] ", options: .backwards) { message = String(message[r.upperBound...]) }
		message = message.replacingOccurrences(of: "Failed to start edge application: ", with: "")
		return String(message.prefix(140))
	}

	// MARK: Runtime

	func start() {
		guard pid == 0 else { return }
		attempts = 0
		wantRunning = true
		spawnRuntime()
	}

	private func spawnRuntime() {
		guard wantRunning, pid == 0 else { return }
		guard Self.isLinked else { wantRunning = false; state = .stopped; return }
		// Never start on a pairing Hosted confirmed revoked (the CLI refuses
		// too, exit 77). Only Link Again, which rewrites pairing.json, clears it.
		if LinkIdentity.load(home: RuntimeLayout.cyrusHome)?.status == .revoked {
			wantRunning = false
			state = .blocked(Self.revokedReason)
			return
		}
		if let mismatch = HostedEnvironment.current.pairingMismatch {
			wantRunning = false
			state = .blocked(mismatch)
			return
		}
		if let reason = DuplicateGuard.conflict(home: RuntimeLayout.cyrusHome) {
			wantRunning = false
			state = .blocked(reason)
			return
		}
		logOffset = Self.logSize()
		startedAt = Date()
		guard let (child, source) = spawn(["start"], onExit: { [weak self] child, code in
			self?.runtimeExited(child, code: code)
		}) else {
			wantRunning = false
			state = .failed("Couldn’t launch the bundled runtime.")
			return
		}
		pid = child
		exitSource = source
		state = .starting(pid: child)
		readinessPoll?.cancel()
		let timer = DispatchSource.makeTimerSource(queue: .main)
		timer.schedule(deadline: .now() + 0.25, repeating: 0.5)
		timer.setEventHandler { [weak self] in self?.checkReadiness() }
		timer.resume()
		readinessPoll = timer
	}

	/// The runtime marks itself ready only after startup completes.
	private func checkReadiness() {
		guard pid != 0, case .starting(let p) = state, p == pid else { return }
		guard let data = try? Data(contentsOf: Self.stateURL),
			let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
			(json["pid"] as? NSNumber)?.int32Value == pid,
			json["phase"] as? String == "ready" else { return }
		readinessPoll?.cancel(); readinessPoll = nil
		attempts = 0
		state = .ready(pid: pid)
	}

	private func runtimeExited(_ child: pid_t, code: Int32) {
		guard child == pid else { return }
		pid = 0
		exitSource = nil
		readinessPoll?.cancel(); readinessPoll = nil
		guard wantRunning else { state = .stopped; return }
		if code == exitAlreadyRunning {
			wantRunning = false
			state = .blocked("Cyrus is already running for this Mac.")
			return
		}
		if code == exitPairingRevoked {
			wantRunning = false
			state = .blocked(Self.revokedReason)
			return
		}
		if code == exitPortInUse {
			// Fail closed: a port conflict won't fix itself, and the runtime
			// stopped before any tunnel connected. Name the process holding it.
			wantRunning = false
			let error = Self.lastError(since: logOffset) ?? ""
			let port = error.range(of: #"Port (\d+)"#, options: .regularExpression)
				.map { String(error[$0].dropFirst(5)) }
			let owner = port.flatMap(portOwner)
			// Hosted routes every device's tunnel to localhost:3456, so another
			// Cyrus (e.g. a production CLI, or this app on another environment)
			// on that port means only one of them can run on this Mac.
			let otherCyrus = owner.flatMap { o in
				DuplicateGuard.arguments(of: o.pid).flatMap(DuplicateGuard.runtimeHome(argv:)).map { home in (o, home) }
			}
			if let p = port, let (o, home) = otherCyrus {
				state = .blocked("Port \(p) is used by another Cyrus (pid \(o.pid), home \((home as NSString).abbreviatingWithTildeInPath)). Cyrus Hosted connects every device on port \(p), so only one Cyrus can run on this Mac at a time. Stop the other one, then choose Retry.")
			} else {
				state = .blocked(port.map { p in
					"Port \(p) is in use\(owner.map { " by \($0.name) (pid \($0.pid))" } ?? ""). Quit it, then choose Retry."
				} ?? "The Cyrus port is in use by another app. Quit it, then choose Retry.")
			}
			return
		}
		let reason = Self.lastError(since: logOffset) ?? "Exited with code \(code)."
		if Date().timeIntervalSince(startedAt) > 60 { attempts = 0 }
		attempts += 1
		if attempts > maxAttempts {
			wantRunning = false
			state = .failed(reason)
			return
		}
		let delay = min(30.0, pow(2.0, Double(attempts)))
		state = .restarting(attempt: attempts, reason: reason)
		log("restarting in \(Int(delay))s (attempt \(attempts)): \(reason)")
		DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
			self?.spawnRuntime()
		}
	}

	/// Graceful stop: SIGTERM the group, then SIGKILL after a grace period.
	func stop(grace: TimeInterval = 10) {
		wantRunning = false
		readinessPoll?.cancel(); readinessPoll = nil
		guard pid != 0 else {
			if case .blocked = state {} else { state = .stopped }
			return
		}
		let target = pid
		log("stopping runtime pid=\(target)")
		kill(-target, SIGTERM)
		let deadline = Date().addingTimeInterval(grace)
		var status: Int32 = 0
		while Date() < deadline {
			if waitpid(target, &status, WNOHANG) == target || kill(target, 0) != 0 { break }
			usleep(100_000)
		}
		if kill(target, 0) == 0 {
			log("runtime did not exit in \(Int(grace))s; SIGKILL")
			kill(-target, SIGKILL)
		}
		exitSource?.cancel(); exitSource = nil
		pid = 0
		state = .stopped
	}

	func restart() {
		stop()
		start()
	}

	static let revokedReason = "Cyrus revoked this pairing. Link this Mac again to reconnect."

	/// Hosted confirmed revocation: stop the runtime (its process group,
	/// including cloudflared) and stay blocked until the Mac is linked again.
	func pairingRevoked() {
		if case .blocked(Self.revokedReason) = state, pid == 0 { return }
		log("pairing revoked by Hosted: stopping runtime")
		stop()
		state = .blocked(Self.revokedReason)
	}

	/// Switch Hosted environments safely: stop this environment's runtime and
	/// wait for its process group (including cloudflared) to exit, persist the
	/// selection, then start the target environment's own pairing. An
	/// unlinked target stays stopped until it is linked. Returns whether the
	/// target is linked.
	@discardableResult
	func switchEnvironment(from previous: HostedEnvironment = HostedEnvironment.current,
		to target: HostedEnvironment) -> Bool {
		log("switching Hosted environment: \(previous.id) -> \(target.id)")
		stop()
		HostedEnvironment.current = target
		log("now on \(target.id) (\(target.appURL.absoluteString)); home=\(RuntimeLayout.cyrusHome) linked=\(Self.isLinked)")
		if Self.isLinked { start() }
		return Self.isLinked
	}

	// MARK: Linking

	/// `cyrus auth --no-start`: saves the pairing and exits, so no tunnel can
	/// connect before the duplicate check. The key travels in the environment,
	/// not argv (argv is visible to every user via `ps`). Then start normally.
	func link(authKey: String, completion: @escaping (LinkOutcome) -> Void) {
		stop()
		let offset = Self.logSize()
		guard let (child, source) = spawn(["auth", "--no-start"], extraEnv: ["CYRUS_AUTH_KEY": authKey], onExit: {
			[weak self] _, code in
			guard let self else { return }
			self.linkPid = 0; self.linkExitSource = nil
			if code == 0 {
				log("link outcome: linked")
				completion(.linked)
				self.start()
			} else if code == exitAlreadyRunning {
				completion(.failed(reason: "Cyrus is already running for this Mac."))
			} else {
				let reason = Self.linkFailureReason(since: offset)
				log("link outcome: failed (\(reason))")
				completion(.failed(reason: reason))
			}
		}) else {
			completion(.failed(reason: "Couldn’t launch the bundled runtime."))
			return
		}
		linkPid = child
		linkExitSource = source
	}

	/// The runtime prints the server's reason on the line after "Authentication failed".
	private static func linkFailureReason(since offset: UInt64) -> String {
		guard let h = try? FileHandle(forReadingFrom: RuntimeLayout.logURL) else { return "" }
		defer { try? h.close() }
		try? h.seek(toOffset: offset)
		let text = String(decoding: h.readDataToEndOfFile(), as: UTF8.self)
		let lines = text.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
		guard let i = lines.firstIndex(where: { $0.contains("Authentication failed") }) else { return "" }
		return lines.dropFirst(i + 1).first { !$0.isEmpty && !$0.hasPrefix("Please") } ?? ""
	}
}

// MARK: - Identity monitor (refresh, file watch, revocation)

/// Keeps the shown identity current and enforces revocation, for both the
/// app and the headless test host:
/// - refreshes from Hosted (`cyrus __refresh-identity`) on start, on demand
///   (menu open, after linking or switching), and every `interval` seconds;
/// - watches the environment's home so a pairing.json change made by any
///   process (a refresh, a re-link) updates the UI promptly;
/// - on a confirmed revocation (two JSON 401s, recorded as "revoked") stops
///   the runtime and blocks restarts. Temporary failures (503, network, a
///   non-JSON page) are recorded as "stale" and change nothing.
final class IdentityMonitor {
	private let supervisor: RuntimeSupervisor
	var onChange: ((LinkIdentity?) -> Void)?
	private var timer: DispatchSourceTimer?
	private var watcher: DispatchSourceFileSystemObject?
	private var watchedHome: String?
	private var lastRefresh: [String: Date] = [:]
	private var inFlight = false
	let interval: TimeInterval = ProcessInfo.processInfo.environment["CYRUS_DEVICE_IDENTITY_REFRESH_SECONDS"]
		.flatMap(TimeInterval.init) ?? 300

	init(supervisor: RuntimeSupervisor) { self.supervisor = supervisor }

	func start() {
		rearm()
		let t = DispatchSource.makeTimerSource(queue: .main)
		t.schedule(deadline: .now() + interval, repeating: interval)
		t.setEventHandler { [weak self] in self?.refreshFromHosted(force: true) }
		t.resume()
		timer = t
		reload()
		refreshFromHosted(force: true)
	}

	/// Watch the selected environment's home (call after linking or switching).
	func rearm() {
		let home = RuntimeLayout.cyrusHome
		guard home != watchedHome || watcher == nil else { return }
		watcher?.cancel(); watcher = nil; watchedHome = home
		try? FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true)
		let fd = open(home, O_EVTONLY)
		guard fd >= 0 else { return }
		let w = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: [.write, .rename, .delete], queue: .main)
		w.setEventHandler { [weak self] in self?.reload() }
		w.setCancelHandler { close(fd) }
		w.resume()
		watcher = w
	}

	/// Re-read pairing.json; enforce revocation; tell the UI.
	func reload() {
		let identity = RuntimeSupervisor.isLinked
			? LinkIdentity.load(home: RuntimeLayout.cyrusHome) ?? LinkIdentity() : nil
		if identity?.status == .revoked { supervisor.pairingRevoked() }
		onChange?(identity)
	}

	func refreshFromHosted(force: Bool = false) {
		let env = HostedEnvironment.current
		guard RuntimeSupervisor.isLinked, !inFlight else { return }
		if !force, let last = lastRefresh[env.id], Date().timeIntervalSince(last) < 30 { return }
		lastRefresh[env.id] = Date()
		inFlight = true
		let layout = RuntimeLayout.current()
		let process = Process()
		process.executableURL = layout.cyrusBinary
		process.arguments = ["__refresh-identity", "--cyrus-home", env.cyrusHome]
		process.environment = layout.environment()
		process.standardOutput = Pipe(); process.standardError = FileHandle.nullDevice
		process.terminationHandler = { [weak self] p in
			DispatchQueue.main.async {
				guard let self else { return }
				self.inFlight = false
				log("identity refresh (\(env.id)): exit \(p.terminationStatus)")
				// Ignore the result if the user switched environments meanwhile.
				if HostedEnvironment.current == env { self.reload() }
			}
		}
		do { try process.run() } catch { inFlight = false; log("identity refresh failed to start: \(error)") }
	}
}

// MARK: - Launch at Login (SMAppService.mainApp) and legacy migration

enum LoginItem {
	static var service: SMAppService { .mainApp }
	/// The prototype's standalone runtime agent. Its plist stays in the bundle
	/// (inert) only so this registration can be found and removed.
	static let legacyAgentPlist = "com.atcyrus.device.runtime.plist"

	static func describe(_ s: SMAppService.Status) -> String {
		switch s {
		case .notRegistered: return "notRegistered"
		case .enabled: return "enabled"
		case .requiresApproval: return "requiresApproval"
		case .notFound: return "notFound"
		@unknown default: return "unknown(\(s.rawValue))"
		}
	}

	/// Turning it off only prevents future automatic launches; the current
	/// app and runtime keep running.
	static func setEnabled(_ enabled: Bool) throws {
		if enabled { try service.register() } else { try service.unregister() }
	}

	/// Remove a legacy runtime launch agent so an upgrade cannot leave launchd
	/// running a second runtime and connector next to the app-owned one.
	/// Returns a description of what happened, for logging and evidence.
	@discardableResult
	static func migrateLegacyAgent() -> String {
		let legacy = SMAppService.agent(plistName: legacyAgentPlist)
		let before = legacy.status
		guard before == .enabled || before == .requiresApproval else {
			return "legacy agent: \(describe(before)); nothing to do"
		}
		do {
			try legacy.unregister()
			return "legacy agent: \(describe(before)) -> unregistered (now \(describe(legacy.status)))"
		} catch {
			return "legacy agent: \(describe(before)); unregister failed: \(error)"
		}
	}
}

// MARK: - Menu bar

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
	let supervisor = RuntimeSupervisor(layout: .current())
	var statusItem: NSStatusItem!
	let statusLine = NSMenuItem(title: "Not linked", action: nil, keyEquivalent: "")
	let detailLine = NSMenuItem(title: "", action: nil, keyEquivalent: "")
	let loginItem = NSMenuItem(title: "Launch Cyrus at Login", action: #selector(toggleLaunchAtLogin), keyEquivalent: "")
	let environmentMenu = NSMenu(title: "Hosted Environment")
	/// Disabled informational lines (identity, environment) under the status.
	var infoItems: [NSMenuItem] = []
	var launchedAtLogin = false
	lazy var linkModel = LinkModel(
		phase: RuntimeSupervisor.isLinked ? .linked(justNow: false) : .form,
		showSplash: true,
		reduceMotion: NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
	lazy var linkWindow = LinkWindowController(model: linkModel)
	static let showWindowNotification = Notification.Name("com.atcyrus.device.showWindow")

	func applicationWillFinishLaunching(_ notification: Notification) {
		// Login-item launches carry keyAELaunchedAsLogInItem in the open event.
		let event = NSAppleEventManager.shared().currentAppleEvent
		launchedAtLogin = event?.eventID == AEEventID(kAEOpenApplication)
			&& event?.paramDescriptor(forKeyword: keyAEPropData)?.enumCodeValue == OSType(keyAELaunchedAsLogInItem)
	}

	func applicationDidFinishLaunching(_ notification: Notification) {
		// One app instance: a second launch (Finder, Spotlight, login) asks the
		// first to show its window and exits before touching the runtime.
		let others = NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "")
			.filter { $0.processIdentifier != getpid() }
		if !others.isEmpty {
			DistributedNotificationCenter.default().postNotificationName(
				Self.showWindowNotification, object: Bundle.main.bundleIdentifier, deliverImmediately: true)
			log("another instance (pid \(others[0].processIdentifier)) is running; exiting")
			NSApp.terminate(nil)
			return
		}
		DistributedNotificationCenter.default().addObserver(
			forName: Self.showWindowNotification, object: Bundle.main.bundleIdentifier, queue: .main
		) { [weak self] _ in MainActor.assumeIsolated { self?.linkWindow.show(splash: false) } }

		log(LoginItem.migrateLegacyAgent())
		log("launch: env=\(HostedEnvironment.current.id) url=\(HostedEnvironment.current.appURL.absoluteString) atLogin=\(launchedAtLogin) linked=\(RuntimeSupervisor.isLinked) home=\(RuntimeLayout.cyrusHome) loginItem=\(LoginItem.describe(LoginItem.service.status))")

		statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
		statusItem.autosaveName = "com.atcyrus.device.status"
		statusItem.button?.image = cyrusMenuBarImage()
		statusItem.button?.toolTip = "Cyrus"
		let menu = NSMenu()
		statusLine.isEnabled = false
		detailLine.isEnabled = false
		detailLine.isHidden = true
		menu.addItem(statusLine)
		menu.addItem(detailLine)
		menu.addItem(.separator())
		menu.addItem(withTitle: "Open Cyrus…", action: #selector(openWindow), keyEquivalent: "o")
		menu.addItem(withTitle: "Link to a Team…", action: #selector(relink), keyEquivalent: "")
		menu.addItem(withTitle: "Restart Cyrus", action: #selector(restartRuntime), keyEquivalent: "r")
		menu.addItem(.separator())
		menu.addItem(loginItem)
		menu.addItem(withTitle: "Open Runtime Log", action: #selector(openLog), keyEquivalent: "")
		let advanced = NSMenuItem(title: "Advanced", action: nil, keyEquivalent: "")
		advanced.submenu = environmentMenu
		menu.addItem(advanced)
		menu.addItem(.separator())
		menu.addItem(withTitle: "Quit Cyrus", action: #selector(quit), keyEquivalent: "q")
		statusItem.menu = menu
		menu.delegate = self

		supervisor.onStateChange = { [weak self] state in self?.render(state) }
		linkModel.onLink = { [weak self] key in
			self?.supervisor.link(authKey: key) { outcome in
				self?.linkModel.linkFinished(outcome)
				self?.refreshIdentity()
				self?.refreshIdentityFromHosted(force: true)
			}
		}
		linkModel.onRestart = { [weak self] in self?.supervisor.restart() }
		linkModel.onQuit = { NSApp.terminate(nil) }
		linkModel.onToggleLaunchAtLogin = { [weak self] in self?.toggleLaunchAtLogin() }
		linkModel.onOpenMenuBarSettings = {
			NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.ControlCenter-Settings.extension")!)
		}
		linkModel.onOpenLog = { [weak self] in self?.openLog() }
		linkModel.onRelink = { [weak self] in self?.relink() }
		linkWindow.onVisibilityChange = { [weak self] shown in
			guard let self else { return }
			log("window \(shown ? "shown" : "closed"); runtime \(self.supervisor.state)")
		}
		linkModel.environmentBadge = HostedEnvironment.current.badge
		rebuildEnvironmentMenu()
		refreshLoginItem()
		render(supervisor.state)

		if RuntimeSupervisor.isLinked { supervisor.start() }
		identityMonitor.start()
		// At sign-in on a linked Mac: run quietly in the menu bar.
		if !(launchedAtLogin && RuntimeSupervisor.isLinked) {
			linkWindow.show(splash: true)
		}
		// Fallback if macOS hides the menu-bar item (notch overflow, or the
		// item is not allowed in System Settings › Menu Bar).
		DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in self?.checkMenuBarVisibility() }
	}

	func checkMenuBarVisibility() {
		let window = statusItem.button?.window
		let onScreen = window.map { w in NSScreen.screens.contains { $0.frame.intersects(w.frame) } } ?? false
		let probed = statusItem.isVisible && onScreen && (window?.occlusionState.contains(.visible) ?? false)
		// QA only: force the fallback so its UI can be captured live. This does
		// not prove detection of a genuinely hidden/blocked item.
		let forced = ProcessInfo.processInfo.environment["CYRUS_DEVICE_QA_FORCE_MENUBAR_HIDDEN"] == "1"
		let visible = probed && !forced
		log("menu bar item visible=\(visible) probed=\(probed)\(forced ? " (QA forced hidden)" : "") isVisible=\(statusItem.isVisible) onScreen=\(onScreen) frame=\(window.map { NSStringFromRect($0.frame) } ?? "none") occlusionVisible=\(window?.occlusionState.contains(.visible) ?? false)")
		linkModel.menuBarHidden = !visible
		if !visible { linkWindow.show(splash: false) }
	}

	/// Opening the app again (Finder, Dock, Spotlight) always reaches the window,
	/// even when the menu-bar item is hidden.
	func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
		if !flag { linkWindow.show(splash: false) }
		return true
	}

	/// Closing the window leaves Cyrus running; only Quit stops it.
	func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

	func rebuildEnvironmentMenu() {
		let current = HostedEnvironment.current
		environmentMenu.removeAllItems()
		let header = NSMenuItem(title: "Hosted Environment", action: nil, keyEquivalent: "")
		header.isEnabled = false
		environmentMenu.addItem(header)
		let choices: [(String, HostedEnvironment)] = DistributionChannel.current.allowsProduction
			? [("Production", .production), ("Staging", .staging)]
			: [("Staging", .staging)] // staging builds cannot select production
		for (title, env) in choices {
			let item = NSMenuItem(title: "\(title) (\(env.appURL.host ?? ""))", action: #selector(selectEnvironment(_:)), keyEquivalent: "")
			item.representedObject = env.isProduction ? "production" : "staging"
			item.state = current == env ? .on : .off
			environmentMenu.addItem(item)
		}
		let custom = NSMenuItem(title: {
			if case .custom(let url) = current { return "Custom (\(url.host ?? ""))…" }
			return "Custom URL…"
		}(), action: #selector(selectEnvironment(_:)), keyEquivalent: "")
		custom.representedObject = "custom"
		if case .custom = current { custom.state = .on }
		environmentMenu.addItem(custom)
	}

	@objc func selectEnvironment(_ sender: NSMenuItem) {
		switch sender.representedObject as? String {
		case "production": switchEnvironment(to: .production)
		case "staging": switchEnvironment(to: .staging)
		default:
			if let url = promptForCustomURL() { switchEnvironment(to: .custom(url)) }
		}
	}

	func promptForCustomURL() -> URL? {
		let alert = NSAlert()
		alert.messageText = "Custom Hosted URL"
		alert.informativeText = "For deploy previews, use the stable preview alias, like https://cyrus-preview-<branch>.vercel.app. This environment keeps its own pairing; you’ll link it separately."
		let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 340, height: 24))
		if case .custom(let url) = HostedEnvironment.current { field.stringValue = url.absoluteString }
		field.placeholderString = "https://cyrus-preview-<branch>.vercel.app"
		alert.accessoryView = field
		alert.addButton(withTitle: "Use URL"); alert.addButton(withTitle: "Cancel")
		NSApp.activate(ignoringOtherApps: true)
		while alert.runModal() == .alertFirstButtonReturn {
			switch HostedEnvironment.validateCustom(field.stringValue) {
			case .invalid(let message):
				alert.informativeText = message
			case .ok(let url, let warning):
				guard let warning else { return url }
				let confirm = NSAlert()
				confirm.messageText = "Use this URL anyway?"
				confirm.informativeText = warning
				confirm.addButton(withTitle: "Use Anyway"); confirm.addButton(withTitle: "Change URL")
				if confirm.runModal() == .alertFirstButtonReturn { return url }
			}
		}
		return nil
	}

	/// Stop the current environment's runtime (its tunnel goes down with its
	/// process group), persist the new selection, then start the new
	/// environment's own pairing, or ask to link it.
	func switchEnvironment(to target: HostedEnvironment) {
		guard target != HostedEnvironment.current else { return }
		let linked = supervisor.switchEnvironment(to: target)
		refreshIdentityFromHosted(force: true)
		rebuildEnvironmentMenu()
		linkModel.environmentBadge = target.badge
		linkModel.error = nil
		linkModel.authKey = ""
		if linked {
			linkModel.phase = .linked(justNow: false)
		} else {
			linkModel.phase = .form
			linkWindow.show(splash: false)
		}
		render(supervisor.state)
	}

	func render(_ state: RuntimeSupervisor.State) {
		let summary = RuntimeSummary(state, linked: RuntimeSupervisor.isLinked)
		statusLine.title = summary.title
		refreshIdentity()
		detailLine.title = summary.detail ?? ""
		detailLine.isHidden = summary.detail == nil
		statusItem?.button?.appearsDisabled = !summary.isHealthy
		linkModel.runtime = summary
	}

	lazy var identityMonitor: IdentityMonitor = {
		let m = IdentityMonitor(supervisor: supervisor)
		m.onChange = { [weak self] _ in self?.refreshIdentity() }
		return m
	}()

	func refreshIdentityFromHosted(force: Bool = false) {
		identityMonitor.rearm()
		identityMonitor.refreshFromHosted(force: force)
	}

	func menuWillOpen(_ menu: NSMenu) { refreshIdentityFromHosted() }

	/// Identity and environment as separate disabled menu lines, plus the
	/// window's identity rows. Read from the selected environment's pairing.
	func refreshIdentity() {
		let identity = RuntimeSupervisor.isLinked ? LinkIdentity.load(home: RuntimeLayout.cyrusHome) ?? LinkIdentity() : nil
		linkModel.identity = identity
		guard let menu = statusItem?.menu else { return }
		infoItems.forEach { menu.removeItem($0) }
		var lines: [String] = []
		if let identity {
			if identity.status == .revoked {
				lines.append("Pairing no longer valid")
			} else {
				lines.append(identity.typeLabel ?? "Link type not reported")
				if let detail = identity.detail { lines.append("\(detail.label): \(detail.value ?? "Not reported")") }
			}
		}
		if let badge = HostedEnvironment.current.badge {
			lines.append("Environment: \(badge.title)")
			lines.append(badge.detail)
		}
		infoItems = lines.map { title in
			let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
			item.isEnabled = false
			return item
		}
		if !infoItems.isEmpty { infoItems.insert(.separator(), at: 0) }
		let start = (menu.items.firstIndex(of: detailLine) ?? 1) + 1
		for (offset, item) in infoItems.enumerated() { menu.insertItem(item, at: start + offset) }
	}

	func refreshLoginItem() {
		let status = LoginItem.service.status
		loginItem.state = status == .enabled ? .on : .off
		loginItem.title = status == .requiresApproval ? "Launch Cyrus at Login (approve in Settings)" : "Launch Cyrus at Login"
		linkModel.launchAtLogin = status
	}

	@objc func toggleLaunchAtLogin() {
		let status = LoginItem.service.status
		do {
			try LoginItem.setEnabled(!(status == .enabled || status == .requiresApproval))
		} catch {
			log("Launch at Login change failed: \(error)")
		}
		let after = LoginItem.service.status
		log("Launch at Login: \(LoginItem.describe(status)) -> \(LoginItem.describe(after))")
		if after == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
		refreshLoginItem()
	}

	@objc func openWindow() { linkWindow.show(splash: false) }
	@objc func relink() {
		linkModel.phase = .form
		linkModel.error = nil
		linkModel.authKey = ""
		linkWindow.show(splash: false)
	}
	@objc func restartRuntime() { supervisor.restart() }
	@objc func openLog() { NSWorkspace.shared.open(RuntimeLayout.logURL) }
	@objc func quit() { NSApp.terminate(nil) }

	func applicationWillTerminate(_ notification: Notification) {
		supervisor.stop()
	}
}

// MARK: - Entry point

let args = CommandLine.arguments
if args.contains("--runtime-agent") || args.contains("--legacy-runtime-agent") {
	// A stale legacy launch-agent job must never start a second runtime.
	exit(0)
} else if let i = args.firstIndex(of: "--render-states"), i + 1 < args.count {
	_ = NSApplication.shared
	MainActor.assumeIsolated { StateRenderer.run(outDir: args[i + 1]) }
} else if args.contains("--login-item-status") {
	print("mainApp=\(LoginItem.describe(LoginItem.service.status)) legacyAgent=\(LoginItem.describe(SMAppService.agent(plistName: LoginItem.legacyAgentPlist).status))")
} else if let i = args.firstIndex(of: "--login-item"), i + 1 < args.count {
	do { try LoginItem.setEnabled(args[i + 1] == "on"); print("ok") } catch { print("error: \(error)") }
	print("mainApp=\(LoginItem.describe(LoginItem.service.status))")
} else if args.contains("--migrate-legacy-agent") {
	print(LoginItem.migrateLegacyAgent())
} else if let i = args.firstIndex(of: "--environment"), i + 1 < args.count {
	// Scripted selection for isolated tests (same persistence the menu uses).
	switch args[i + 1] {
	case "production":
		guard DistributionChannel.current.allowsProduction else { print("invalid: this staging build cannot select production"); exit(2) }
		HostedEnvironment.current = .production
	case "staging": HostedEnvironment.current = .staging
	default:
		switch HostedEnvironment.validateCustom(args[i + 1]) {
		case .ok(let url, let warning):
			HostedEnvironment.current = .custom(url)
			if let warning { print("warning: \(warning)") }
		case .invalid(let message): print("invalid: \(message)"); exit(2)
		}
	}
	print("selected \(HostedEnvironment.current.id) \(HostedEnvironment.current.appURL.absoluteString)")
} else if args.contains("--environment-status") {
	let env = HostedEnvironment.current
	print("environment=\(env.id) url=\(env.appURL.absoluteString) home=\(env.cyrusHome) linked=\(RuntimeSupervisor.isLinked) paired=\(env.pairedURL ?? "-") mismatch=\(env.pairingMismatch ?? "none")")
	if let id = LinkIdentity.load(home: env.cyrusHome) {
		print("identity: status=\(id.status.rawValue) type=\(id.typeLabel ?? "not-reported") \(id.detail.map { "\($0.label)=\($0.value ?? "not-reported")" } ?? "")")
	}
} else if args.contains("--duplicate-check") {
	print(DuplicateGuard.conflict(home: RuntimeLayout.cyrusHome) ?? "no conflict")
	for r in DuplicateGuard.otherRuntimes(excluding: []) { print("other: pid=\(r.pid) \(r.summary) home=\(r.home)") }
} else if args.contains("--headless") {
	// Supervisor without UI, for scripted testing. SIGTERM/SIGINT → graceful stop.
	let supervisor = RuntimeSupervisor(layout: .current())
	let monitor = IdentityMonitor(supervisor: supervisor)
	monitor.onChange = { identity in log("identity: \(identity?.status.rawValue ?? "none")") }
	if let key = ProcessInfo.processInfo.environment["CYRUS_DEVICE_TEST_LINK_KEY"] {
		supervisor.link(authKey: key) { outcome in
			log("headless link outcome: \(outcome)")
			monitor.rearm(); monitor.refreshFromHosted(force: true)
		}
	} else {
		supervisor.start()
	}
	monitor.start()
	var signalSources: [DispatchSourceSignal] = []
	// SIGHUP: re-read the persisted environment selection and switch to it
	// (what the menu does), so switching is testable without a GUI.
	var selected = HostedEnvironment.current
	signal(SIGHUP, SIG_IGN)
	let hup = DispatchSource.makeSignalSource(signal: SIGHUP, queue: .main)
	hup.setEventHandler {
		let target = HostedEnvironment.current
		guard target != selected else { log("SIGHUP: environment unchanged"); return }
		// The selection file already names the target; never rewrite it here.
		supervisor.switchEnvironment(from: selected, to: target)
		selected = target
		monitor.rearm(); monitor.refreshFromHosted(force: true)
	}
	hup.resume()
	signalSources.append(hup)
	for sig in [SIGTERM, SIGINT] {
		signal(sig, SIG_IGN)
		let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
		src.setEventHandler { supervisor.stop(); log("host exiting"); exit(0) }
		src.resume()
		signalSources.append(src)
	}
	dispatchMain()
} else {
	MainActor.assumeIsolated {
		let app = NSApplication.shared
		let delegate = AppDelegate()
		app.delegate = delegate
		app.setActivationPolicy(.accessory)
		app.run()
	}
}
