// CYPACK-1682 spike: minimal macOS host for a Bun-compiled Cyrus runtime.
//
// Disposable proof of concept. Not production code.
//
// Two ways to own the runtime are compared:
//   1. Swift-owned child: this app spawns `cyrus start` in its own process
//      group, restarts it with backoff, and stops it on quit.
//   2. Per-user launch agent: SMAppService.agent registers
//      Contents/Library/LaunchAgents/com.atcyrus.device.runtime.plist. launchd
//      runs this same executable with `--runtime-agent`, which execs the runtime.
//
// Bundle layout (built by spikes/macos-app/build-app.sh):
//   Contents/MacOS/CyrusDevice                 (this binary)
//   Contents/Resources/runtime/cyrus           (bun --compile binary)
//   Contents/Resources/runtime/cyrus-assets/   (prompts, skills plugin)
//   Contents/Resources/runtime/bin/cloudflared
//   Contents/Resources/runtime/bin/claude      (optional; else ~/.local/bin/claude)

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

	/// Cyrus home. Overridable so the spike never touches a real ~/.cyrus.
	static var cyrusHome: String {
		ProcessInfo.processInfo.environment["CYRUS_DEVICE_HOME"]
			?? (NSHomeDirectory() as NSString).appendingPathComponent(".cyrus")
	}

	static var logURL: URL {
		let dir = ProcessInfo.processInfo.environment["CYRUS_DEVICE_LOG_DIR"].map { URL(fileURLWithPath: $0) }
			?? FileManager.default.homeDirectoryForCurrentUser
			.appendingPathComponent("Library/Logs/CyrusDevice", isDirectory: true)
		try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
		return dir.appendingPathComponent("runtime.log")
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

	/// Apps launched from Finder or launchd get PATH=/usr/bin:/bin:/usr/sbin:/sbin.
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

// MARK: - Swift-owned child process supervisor

final class RuntimeSupervisor {
	enum State: Equatable {
		case stopped, starting, running(pid: pid_t), backingOff(attempt: Int), failed(String)
	}

	private let layout: RuntimeLayout
	private var pid: pid_t = 0
	private var exitSource: DispatchSourceProcess?
	private var command: [String] = ["start"]
	private var wantRunning = false
	private var attempts = 0
	private var startedAt = Date()
	private let maxAttempts = 5
	var onStateChange: ((State) -> Void)?
	private(set) var state: State = .stopped { didSet { onStateChange?(state) } }

	/// Outcome of `cyrus auth`. Success is detected when the runtime writes
	/// fresh pairing credentials to `<home>/.env`; failure when the process exits
	/// first. The runtime keeps running as `start` after a successful link.
	enum LinkOutcome { case linked, failed(reason: String) }
	private var pendingLink: ((LinkOutcome) -> Void)?
	private var linkPoll: Timer?
	private var linkLogOffset: UInt64 = 0
	private var linkStartedAt = Date.distantPast

	/// Credentials were written by this link attempt (not left over from before).
	private var linkCredentialsWritten: Bool {
		let attrs = try? FileManager.default.attributesOfItem(atPath: Self.envURL.path)
		let modified = attrs?[.modificationDate] as? Date ?? .distantPast
		return modified >= linkStartedAt.addingTimeInterval(-1) && Self.isLinked
	}

	init(layout: RuntimeLayout) { self.layout = layout }

	static var envURL: URL { URL(fileURLWithPath: RuntimeLayout.cyrusHome).appendingPathComponent(".env") }

	/// Whether this Mac already holds pairing credentials.
	static var isLinked: Bool {
		(try? String(contentsOf: envURL, encoding: .utf8))?.contains("CYRUS_API_KEY=") ?? false
	}

	/// `cyrus auth <key>` links and then keeps running as `start` in-process,
	/// so later restarts must use plain `start`.
	/// Spike limitation: the key is visible in the child's argv to same-user `ps`.
	func link(authKey: String, completion: @escaping (LinkOutcome) -> Void) {
		stop()
		command = ["auth", authKey]
		linkLogOffset = (try? FileManager.default.attributesOfItem(atPath: RuntimeLayout.logURL.path)[.size] as? UInt64) ?? 0
		let startedAt = Date()
		linkStartedAt = startedAt
		pendingLink = completion
		start()
		linkPoll = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
			guard let self, self.pendingLink != nil else { return }
			if self.linkCredentialsWritten {
				self.finishLink(.linked)
			} else if Date().timeIntervalSince(startedAt) > 45 {
				self.stop()
				self.finishLink(.failed(reason: "Linking timed out."))
			}
		}
	}

	private func finishLink(_ outcome: LinkOutcome) {
		linkPoll?.invalidate(); linkPoll = nil
		let done = pendingLink; pendingLink = nil
		log("link outcome: \(outcome)")
		done?(outcome)
	}

	/// The runtime prints the server's reason on the line after "Authentication failed".
	private func linkFailureReason() -> String {
		guard let h = try? FileHandle(forReadingFrom: RuntimeLayout.logURL) else { return "" }
		defer { try? h.close() }
		try? h.seek(toOffset: linkLogOffset)
		let text = String(decoding: h.readDataToEndOfFile(), as: UTF8.self)
		let lines = text.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
		guard let i = lines.firstIndex(where: { $0.contains("Authentication failed") }) else { return "" }
		return lines.dropFirst(i + 1).first { !$0.isEmpty && !$0.hasPrefix("Please") } ?? ""
	}

	func start() {
		guard pid == 0 else { return }
		wantRunning = true
		state = .starting
		spawn()
	}

	private func spawn() {
		let args = layout.arguments(command)
		let env = layout.environment().map { "\($0.key)=\($0.value)" }
		let logPath = RuntimeLayout.logURL.path

		var fileActions: posix_spawn_file_actions_t? = nil
		posix_spawn_file_actions_init(&fileActions)
		posix_spawn_file_actions_addopen(&fileActions, 1, logPath, O_WRONLY | O_CREAT | O_APPEND, 0o600)
		posix_spawn_file_actions_adddup2(&fileActions, 1, 2)
		posix_spawn_file_actions_addopen(&fileActions, 0, "/dev/null", O_RDONLY, 0)
		var attrs: posix_spawnattr_t? = nil
		posix_spawnattr_init(&attrs)
		// New process group so stop() also reaches cloudflared and agent children.
		// Reset signal dispositions and mask: the host may ignore SIGTERM itself
		// (headless mode uses a dispatch source), and ignored dispositions are
		// inherited across exec, which made the runtime deaf to SIGTERM.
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
			state = .failed("spawn failed: \(String(cString: strerror(rc)))")
			log("spawn failed rc=\(rc)")
			return
		}
		pid = child
		startedAt = Date()
		log("spawned runtime pid=\(child) args=\(command.first ?? "")")
		if command.first == "auth" { command = ["start"] }
		state = .running(pid: child)

		let source = DispatchSource.makeProcessSource(identifier: child, eventMask: .exit, queue: .main)
		source.setEventHandler { [weak self] in self?.reap() }
		source.resume()
		exitSource = source
	}

	private func reap() {
		var status: Int32 = 0
		waitpid(pid, &status, 0)
		let exitedPid = pid
		pid = 0
		exitSource?.cancel(); exitSource = nil
		// Clean up any grandchildren left in the group (cloudflared, claude).
		kill(-exitedPid, SIGTERM)
		log("runtime pid=\(exitedPid) exited status=\(status)")

		if pendingLink != nil, linkCredentialsWritten {
			// Linked, then the runtime exited before the poll noticed (for
			// example the tunnel failed). Report the link; the normal restart
			// policy below handles the runtime.
			finishLink(.linked)
		} else if pendingLink != nil {
			// A failed link must not fall into the crash-restart loop.
			wantRunning = false
			state = .stopped
			finishLink(.failed(reason: linkFailureReason()))
			return
		}
		guard wantRunning else { state = .stopped; return }
		if Date().timeIntervalSince(startedAt) > 60 { attempts = 0 }
		attempts += 1
		if attempts > maxAttempts {
			state = .failed("runtime exited \(maxAttempts) times; see log")
			return
		}
		let delay = min(30.0, pow(2.0, Double(attempts)))
		state = .backingOff(attempt: attempts)
		log("restarting in \(Int(delay))s (attempt \(attempts))")
		DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
			guard let self, self.wantRunning, self.pid == 0 else { return }
			self.spawn()
		}
	}

	/// Graceful stop: SIGTERM the group, then SIGKILL after a grace period.
	func stop(grace: TimeInterval = 10) {
		wantRunning = false
		guard pid != 0 else { state = .stopped; return }
		let target = pid
		log("stopping runtime pid=\(target)")
		kill(-target, SIGTERM)
		let deadline = Date().addingTimeInterval(grace)
		while Date() < deadline {
			if kill(target, 0) != 0 { break }
			// Let the dispatch source reap if we are on a run loop; otherwise poll.
			var status: Int32 = 0
			if waitpid(target, &status, WNOHANG) == target { break }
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
}

// MARK: - Launch agent (SMAppService)

enum LaunchAgent {
	static let plistName = "com.atcyrus.device.runtime.plist"
	static var service: SMAppService { SMAppService.agent(plistName: plistName) }

	static func describe(_ s: SMAppService.Status) -> String {
		switch s {
		case .notRegistered: return "notRegistered"
		case .enabled: return "enabled"
		case .requiresApproval: return "requiresApproval"
		case .notFound: return "notFound"
		@unknown default: return "unknown(\(s.rawValue))"
		}
	}

	/// launchd entry point: replace this process with the runtime so launchd
	/// supervises cyrus directly (KeepAlive, logout teardown).
	static func execRuntime() -> Never {
		let layout = RuntimeLayout.current()
		let args = layout.arguments(["start"])
		let env = layout.environment().map { "\($0.key)=\($0.value)" }
		let cArgs = args.map { strdup($0) } + [nil]
		let cEnv = env.map { strdup($0) } + [nil]
		execve(args[0], cArgs, cEnv)
		log("execve failed: \(String(cString: strerror(errno)))")
		exit(78) // EX_CONFIG
	}
}

// MARK: - Menu bar

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
	let supervisor = RuntimeSupervisor(layout: .current())
	var statusItem: NSStatusItem!
	let statusLine = NSMenuItem(title: "Cyrus is stopped", action: nil, keyEquivalent: "")
	let agentLine = NSMenuItem(title: "", action: nil, keyEquivalent: "")
	lazy var linkModel = LinkModel(
		phase: RuntimeSupervisor.isLinked ? .linked(justNow: false) : .form,
		showSplash: true,
		reduceMotion: NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
	lazy var linkWindow = LinkWindowController(model: linkModel)

	func applicationDidFinishLaunching(_ notification: Notification) {
		statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
		statusItem.button?.image = cyrusMenuBarImage()
		statusItem.button?.toolTip = "Cyrus"
		let menu = NSMenu()
		statusLine.isEnabled = false
		menu.addItem(statusLine)
		menu.addItem(.separator())
		menu.addItem(withTitle: "Open Cyrus…", action: #selector(openWindow), keyEquivalent: "o")
		menu.addItem(withTitle: "Link to a Team…", action: #selector(relink), keyEquivalent: "")
		menu.addItem(withTitle: "Restart Cyrus", action: #selector(restartRuntime), keyEquivalent: "r")
		menu.addItem(withTitle: "Open Runtime Log", action: #selector(openLog), keyEquivalent: "")
		menu.addItem(.separator())
		agentLine.isEnabled = false
		menu.addItem(agentLine)
		menu.addItem(withTitle: "Run in Background at Login", action: #selector(toggleAgent), keyEquivalent: "")
		menu.addItem(.separator())
		menu.addItem(withTitle: "Quit Cyrus", action: #selector(quit), keyEquivalent: "q")
		statusItem.menu = menu

		supervisor.onStateChange = { [weak self] state in self?.render(state) }
		linkModel.onLink = { [weak self] key in
			self?.supervisor.link(authKey: key) { outcome in self?.linkModel.linkFinished(outcome) }
		}
		refreshAgentLine()

		if LaunchAgent.service.status == .enabled {
			// launchd owns the runtime; don't start a second copy.
			statusLine.title = "Cyrus is running (launch agent)"
		} else if RuntimeSupervisor.isLinked {
			supervisor.start()
		} else {
			statusLine.title = "Not linked"
		}
		linkWindow.show(splash: true)
	}

	/// Clicking the app in Finder/Dock again reopens the window.
	func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
		if !flag { linkWindow.show(splash: false) }
		return true
	}

	/// Closing the window leaves Cyrus running; only Quit stops it.
	func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

	func render(_ state: RuntimeSupervisor.State) {
		switch state {
		case .stopped: statusLine.title = RuntimeSupervisor.isLinked ? "Cyrus is stopped" : "Not linked"
		case .starting: statusLine.title = "Cyrus is starting…"
		case .running: statusLine.title = "Cyrus is running"
		case .backingOff(let n): statusLine.title = "Cyrus is restarting (attempt \(n))"
		case .failed: statusLine.title = "Cyrus stopped after repeated errors"
		}
		statusItem.button?.appearsDisabled = { if case .running = state { return false }; return true }()
	}

	func refreshAgentLine() {
		agentLine.title = "Launch agent: \(LaunchAgent.describe(LaunchAgent.service.status))"
	}

	@objc func openWindow() { linkWindow.show(splash: false) }
	@objc func relink() {
		linkModel.phase = .form
		linkModel.error = nil
		linkModel.authKey = ""
		linkWindow.show(splash: false)
	}
	@objc func restartRuntime() { supervisor.stop(); supervisor.start() }
	@objc func openLog() { NSWorkspace.shared.open(RuntimeLayout.logURL) }
	@objc func toggleAgent() {
		do {
			if LaunchAgent.service.status == .enabled {
				try LaunchAgent.service.unregister()
			} else {
				supervisor.stop()
				try LaunchAgent.service.register()
			}
		} catch {
			log("launch agent toggle failed: \(error)")
			if LaunchAgent.service.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
		}
		refreshAgentLine()
	}
	@objc func quit() { NSApp.terminate(nil) }

	func applicationWillTerminate(_ notification: Notification) {
		supervisor.stop()
	}
}

// MARK: - Entry point

let args = CommandLine.arguments
if args.contains("--runtime-agent") {
	LaunchAgent.execRuntime()
} else if let i = args.firstIndex(of: "--render-states"), i + 1 < args.count {
	_ = NSApplication.shared
	MainActor.assumeIsolated { StateRenderer.run(outDir: args[i + 1]) }
} else if args.contains("--agent-status") {
	print(LaunchAgent.describe(LaunchAgent.service.status))
} else if args.contains("--agent-register") {
	do { try LaunchAgent.service.register(); print("registered") } catch { print("register error: \(error)") }
	print(LaunchAgent.describe(LaunchAgent.service.status))
} else if args.contains("--agent-unregister") {
	do { try LaunchAgent.service.unregister(); print("unregistered") } catch { print("unregister error: \(error)") }
	print(LaunchAgent.describe(LaunchAgent.service.status))
} else if args.contains("--headless") {
	// Supervisor without UI, for scripted testing. SIGTERM/SIGINT → graceful stop.
	let supervisor = RuntimeSupervisor(layout: .current())
	supervisor.onStateChange = { log("state: \($0)") }
	if let i = args.firstIndex(of: "--link"), i + 1 < args.count {
		supervisor.link(authKey: args[i + 1]) { outcome in log("headless link outcome: \(outcome)") }
	} else {
		supervisor.start()
	}
	var signalSources: [DispatchSourceSignal] = []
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
