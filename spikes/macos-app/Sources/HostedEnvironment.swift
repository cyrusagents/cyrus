// CYPACK-1682 spike: developer/QA selector for which Cyrus Hosted the app
// links and runs against. Production is the default.
//
// Isolation: every environment has its own Cyrus home (pairing `.env`, tunnel
// token, API key, GitHub tokens, repos, worktrees, runtime lock) and its own
// log. The runtime's `.env` overrides process env (dotenv `override: true`), so
// a home always talks to the Hosted it was linked against; separate homes are
// what keep preview testing from ever reusing production identity or its
// connector. Each environment must be linked separately.

import CryptoKit
import Foundation

/// Which distribution this build is: stamped into Info.plist by
/// distribution/package-release.sh. Developer builds have no stamp.
enum DistributionChannel: String {
	case production, staging, development
	static var current: DistributionChannel {
		(Bundle.main.object(forInfoDictionaryKey: "CyrusDistributionChannel") as? String)
			.flatMap(DistributionChannel.init(rawValue:)) ?? .development
	}
	/// Staging builds can never select or connect to production.
	var allowsProduction: Bool { self != .staging }
}

enum HostedEnvironment: Equatable {
	case production
	case staging
	case custom(URL)

	static let productionURL = URL(string: "https://app.atcyrus.com")!
	static let stagingURL = URL(string: "https://staging.app.atcyrus.com")!

	var appURL: URL {
		switch self {
		case .production: return Self.productionURL
		case .staging: return Self.stagingURL
		case .custom(let url): return url
		}
	}

	/// Directory name under the base. A custom URL is keyed by its origin, so
	/// two preview aliases never share a pairing.
	var id: String {
		switch self {
		case .production: return "production"
		case .staging: return "staging"
		case .custom(let url):
			let digest = SHA256.hash(data: Data(url.absoluteString.utf8))
			let short = digest.prefix(4).map { String(format: "%02x", $0) }.joined()
			return "custom-\(url.host ?? "host")-\(short)"
		}
	}

	var isProduction: Bool { self == .production }

	var label: String {
		switch self {
		case .production: return "Production"
		case .staging: return "Staging"
		case .custom: return "Custom"
		}
	}

	/// Shown for non-production selections, as two separate lines.
	var badge: EnvironmentBadge? {
		isProduction ? nil : EnvironmentBadge(
			title: label,
			detail: "\(appURL.host ?? appURL.absoluteString)\(appURL.port.map { ":\($0)" } ?? "")")
	}

	// MARK: Validation

	enum ValidationResult: Equatable {
		case ok(URL, warning: String?)
		case invalid(String)
	}

	/// Accepts an https origin (or http for loopback fixtures). Strips any path.
	static func validateCustom(_ raw: String) -> ValidationResult {
		let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
		guard var parts = URLComponents(string: trimmed), let scheme = parts.scheme?.lowercased(),
			let host = parts.host?.lowercased(), !host.isEmpty
		else { return .invalid("Enter a full URL, like https://cyrus-preview-my-branch.vercel.app") }
		let loopback = host == "localhost" || host == "127.0.0.1" || host == "::1"
		guard scheme == "https" || (scheme == "http" && loopback) else {
			return .invalid("Use https (http is allowed only for localhost).")
		}
		if host == productionURL.host || host == stagingURL.host {
			return .invalid("Use the Production or Staging option for that URL.")
		}
		parts.scheme = scheme; parts.host = host
		parts.path = ""; parts.query = nil; parts.fragment = nil; parts.user = nil; parts.password = nil
		guard let url = parts.url else { return .invalid("That URL isn’t valid.") }
		// Vercel immutable deployment: <project>-<9-char hash>-<scope>.vercel.app
		var warning: String?
		if host.hasSuffix(".vercel.app"), !host.hasPrefix("cyrus-preview-"),
			host.range(of: #"-[a-z0-9]{9}-[a-z0-9-]+\.vercel\.app$"#, options: .regularExpression) != nil {
			warning = "This looks like an immutable deployment URL. Use the branch’s stable preview alias (https://cyrus-preview-<branch>.vercel.app) so the pairing survives redeploys."
		}
		return .ok(url, warning: warning)
	}

	// MARK: Persistence

	/// Base directory holding one home per environment and the selection file.
	/// `CYRUS_DEVICE_HOME` overrides it for isolated testing.
	static var baseDirectory: String {
		if let override = ProcessInfo.processInfo.environment["CYRUS_DEVICE_HOME"] { return override }
		// Staging builds keep their own data, apart from a production install.
		let folder = DistributionChannel.current == .staging ? "Cyrus Staging" : "Cyrus"
		return (NSHomeDirectory() as NSString).appendingPathComponent("Library/Application Support/\(folder)")
	}

	private static var selectionURL: URL {
		URL(fileURLWithPath: baseDirectory).appendingPathComponent("hosted-environment.json")
	}

	/// The persisted selection, used by Finder and Launch at Login launches
	/// alike. A file in the base directory (not UserDefaults) keeps isolated
	/// test bases fully separate from a real installation.
	static var current: HostedEnvironment {
		get {
			let fallback: HostedEnvironment = DistributionChannel.current.allowsProduction ? .production : .staging
			guard let data = try? Data(contentsOf: selectionURL),
				let json = try? JSONSerialization.jsonObject(with: data) as? [String: String]
			else { return fallback }
			switch json["kind"] {
			case "staging": return .staging
			case "custom":
				if let raw = json["url"], case .ok(let url, _) = validateCustom(raw) { return .custom(url) }
				return fallback
			default: return fallback
			}
		}
		set {
			// A staging build refuses to persist production.
			if newValue == .production && !DistributionChannel.current.allowsProduction { return }
			var json = ["kind": newValue.isProduction ? "production" : (newValue == .staging ? "staging" : "custom")]
			if case .custom(let url) = newValue { json["url"] = url.absoluteString }
			try? FileManager.default.createDirectory(atPath: baseDirectory, withIntermediateDirectories: true)
			if let data = try? JSONSerialization.data(withJSONObject: json, options: [.prettyPrinted, .sortedKeys]) {
				try? data.write(to: selectionURL, options: .atomic)
			}
		}
	}

	/// This environment's own Cyrus home.
	var cyrusHome: String {
		(Self.baseDirectory as NSString).appendingPathComponent("environments/\(id)")
	}

	/// The Hosted URL this environment's pairing was made against, if linked.
	var pairedURL: String? {
		guard let env = try? String(contentsOfFile: (cyrusHome as NSString).appendingPathComponent(".env"), encoding: .utf8)
		else { return nil }
		return env.split(separator: "\n").lazy
			.map { $0.trimmingCharacters(in: .whitespaces) }
			.first { $0.hasPrefix("CYRUS_APP_URL=") }
			.map { String($0.dropFirst("CYRUS_APP_URL=".count)) }
	}

	/// The home must never run against a different Hosted than selected.
	var pairingMismatch: String? {
		guard let paired = pairedURL, !paired.isEmpty else { return nil }
		let normalize = { (s: String) in s.hasSuffix("/") ? String(s.dropLast()) : s }
		return normalize(paired) == normalize(appURL.absoluteString)
			? nil
			: "This pairing was made with \(paired), not \(appURL.absoluteString). Link again."
	}
}
