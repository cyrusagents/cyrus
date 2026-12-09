// CYPACK-1682 spike: device-linking window and menu-bar icon.
//
// Motion follows Emil Kowalski's animation guidance
// (github.com/emilkowalski/skills: animate, apple-design):
//   - Gate: the window opens occasionally (first run or re-link), so a brief
//     brand reveal fits the delight budget. It never blocks input: a click or
//     any key skips it.
//   - Enter/exit: opacity plus a gentle scale from 0.96 (never from 0), on the
//     strong ease-out curve cubic-bezier(0.23, 1, 0.32, 1). No ease-in anywhere.
//   - State changes (form → linking → linked): short crossfades under 300 ms.
//   - Reduced motion: opacity-only crossfades with a shorter hold, no scale or
//     movement.
// The splash timeline is a pure function of elapsed time, so the live
// animation and the offscreen frame renders use the same values.

import AppKit
import ServiceManagement
import SwiftUI

// MARK: - Environment badge and pairing identity

struct EnvironmentBadge: Equatable {
	let title: String   // "Staging"
	let detail: String  // "staging.app.atcyrus.com"
}

/// What this Mac is linked as, from `<home>/pairing.json` (written by
/// `cyrus auth` from Hosted's `config.identity` and kept current by
/// `cyrus __refresh-identity`; CYHOST-1574 schema v1 + `owner.email`).
/// Never inferred: unreported fields stay nil and the UI says so.
struct LinkIdentity: Equatable {
	enum Status: String { case current, stale, revoked, unknown }
	var status: Status = .unknown
	var kind: String?          // "personal" | "shared"
	var ownerEmail: String?    // personal devices only
	var workspaceName: String? // the team
	var isFixture = false

	/// "Personal device" / "Team runner" (Hosted's terms); nil if unreported.
	var typeLabel: String? {
		switch kind {
		case "personal": return "Personal device"
		case "shared": return "Team runner"
		default: return nil
		}
	}

	/// Connor's rule: a personal device shows its account email; a team
	/// runner shows its team name.
	var detail: (label: String, value: String?)? {
		switch kind {
		case "personal": return ("Account", ownerEmail)
		case "shared": return ("Team", workspaceName)
		default: return nil
		}
	}

	static func load(home: String) -> LinkIdentity? {
		let url = URL(fileURLWithPath: home).appendingPathComponent("pairing.json")
		guard let data = try? Data(contentsOf: url),
			let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
			json["schemaVersion"] as? Int == 1 else { return nil }
		let status = Status(rawValue: json["status"] as? String ?? "") ?? .unknown
		guard let id = json["identity"] as? [String: Any] else { return LinkIdentity(status: status) }
		func text(_ key: String) -> String? { (id[key] as? String).flatMap { $0.isEmpty ? nil : $0 } }
		let kind = text("kind")
		return LinkIdentity(
			status: status,
			kind: kind == "personal" || kind == "shared" ? kind : nil,
			ownerEmail: kind == "personal" ? text("ownerEmail") : nil,
			workspaceName: text("workspaceName"))
	}
}

// MARK: - Runtime status shown in the menu and the window

/// One truthful description of the runtime, derived from supervisor state.
/// Pairing ("This Mac is linked") is separate and never implies running.
struct RuntimeSummary: Equatable {
	enum Tone: Equatable { case healthy, working, warning, error, idle }
	var title: String
	var detail: String?
	var tone: Tone
	var isHealthy: Bool { tone == .healthy }

	init(title: String, detail: String? = nil, tone: Tone) {
		self.title = title; self.detail = detail; self.tone = tone
	}

	init(_ state: RuntimeSupervisor.State, linked: Bool) {
		switch state {
		case .stopped:
			self.init(title: linked ? "Cyrus is stopped" : "Not linked", tone: .idle)
		case .starting:
			self.init(title: "Cyrus is starting…", tone: .working)
		case .ready:
			self.init(title: "Cyrus is running", tone: .healthy)
		case .restarting(let attempt, let reason):
			self.init(title: "Restarting (attempt \(attempt))", detail: Self.plain(reason), tone: .warning)
		case .blocked(let reason):
			self.init(title: "Cyrus didn’t start", detail: reason, tone: .error)
		case .failed(let reason):
			self.init(title: "Stopped after repeated errors", detail: Self.plain(reason), tone: .error)
		}
	}

	/// Plain-language reason; the raw runtime error stays in the log.
	static func plain(_ reason: String) -> String {
		if reason.contains("Cloudflare tunnel") { return "Couldn’t open the connection to Cyrus. Check the log for details." }
		return reason
	}
}

// MARK: - Cyrus mark (packages/design-system/src/assets/cyrus-mark.svg in cyrus-hosted)

struct CyrusMark: Shape {
	func path(in rect: CGRect) -> Path {
		let s = min(rect.width, rect.height) / 257
		let ox = rect.minX + (rect.width - 257 * s) / 2
		let oy = rect.minY + (rect.height - 257 * s) / 2
		func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: ox + x * s, y: oy + y * s) }
		var path = Path()
		// Bottom diamond
		path.move(to: p(179.55, 205.2))
		path.addLine(to: p(128.25, 256.501))
		path.addLine(to: p(76.9502, 205.2))
		path.addLine(to: p(128.25, 153.9))
		path.closeSubpath()
		// Bowl
		path.move(to: p(230.88, 51.3298))
		path.addCurve(to: p(256.5, 128.25), control1: p(246.967, 72.7594), control2: p(256.5, 99.3914))
		path.addCurve(to: p(253.933, 153.9), control1: p(256.5, 137.034), control2: p(255.615, 145.612))
		path.addLine(to: p(2.56641, 153.9))
		path.addCurve(to: p(0, 128.25), control1: p(0.884049, 145.612), control2: p(0, 137.034))
		path.addCurve(to: p(25.6152, 51.3337), control1: p(0, 99.3934), control2: p(9.53056, 72.7625))
		path.addLine(to: p(25.6504, 51.2996))
		path.addLine(to: p(128.249, 153.899))
		path.addLine(to: p(230.85, 51.2996))
		path.closeSubpath()
		// Top flame
		path.move(to: p(128.249, 0.273193))
		path.addCurve(to: p(179.496, 51.3533), control1: p(140.075, 21.8173), control2: p(157.909, 39.5959))
		path.addLine(to: p(128.25, 102.6))
		path.addLine(to: p(77.0029, 51.3533))
		path.addCurve(to: p(128.249, 0.273193), control1: p(98.59, 39.596), control2: p(116.423, 21.8172))
		path.closeSubpath()
		return path
	}
}

/// Template image for the menu bar, so macOS tints it for light, dark and
/// highlighted menu bars.
func cyrusMenuBarImage(pointSize: CGFloat = 16) -> NSImage {
	let image = NSImage(size: NSSize(width: pointSize, height: pointSize), flipped: true) { rect in
		let cg = NSGraphicsContext.current!.cgContext
		cg.addPath(CyrusMark().path(in: rect.insetBy(dx: 0.5, dy: 0.5)).cgPath)
		cg.setFillColor(NSColor.black.cgColor)
		cg.fillPath()
		return true
	}
	image.isTemplate = true
	image.accessibilityDescription = "Cyrus"
	return image
}

// MARK: - Motion

/// cubic-bezier(x1, y1, x2, y2) evaluated like CSS (Newton–Raphson on x).
struct CubicBezier {
	let x1, y1, x2, y2: Double
	static let easeOut = CubicBezier(x1: 0.23, y1: 1, x2: 0.32, y2: 1)

	func callAsFunction(_ t: Double) -> Double {
		let t = min(max(t, 0), 1)
		func bx(_ u: Double) -> Double { 3 * (1 - u) * (1 - u) * u * x1 + 3 * (1 - u) * u * u * x2 + u * u * u }
		func by(_ u: Double) -> Double { 3 * (1 - u) * (1 - u) * u * y1 + 3 * (1 - u) * u * u * y2 + u * u * u }
		func dx(_ u: Double) -> Double { 3 * (1 - u) * (1 - u) * x1 + 6 * (1 - u) * u * (x2 - x1) + 3 * u * u * (1 - x2) }
		var u = t
		for _ in 0..<8 {
			let err = bx(u) - t
			let d = dx(u)
			if abs(err) < 1e-6 || abs(d) < 1e-6 { break }
			u = min(max(u - err / d, 0), 1)
		}
		return by(u)
	}
}

extension Animation {
	/// SwiftUI equivalent of the strong ease-out curve.
	static func strongEaseOut(_ duration: Double) -> Animation {
		.timingCurve(0.23, 1, 0.32, 1, duration: duration)
	}
}

/// One frame of the splash → form handoff.
struct SplashFrame {
	var logoOpacity: Double
	var logoScale: Double
	var formOpacity: Double
	var formOffset: Double
}

/// Splash timeline. Values tuned by rendering frame strips (see `--render-states`).
struct SplashTiming {
	let reduceMotion: Bool

	// Full motion (seconds)
	private var fadeIn: Double { reduceMotion ? 0.20 : 0.50 }
	private var holdUntil: Double { reduceMotion ? 0.55 : 0.80 }
	private var fadeOut: Double { reduceMotion ? 0.18 : 0.30 }
	private var formIn: Double { reduceMotion ? 0.20 : 0.35 }
	/// The form starts entering slightly before the logo has fully gone, so
	/// there is never an empty window.
	private var formStart: Double { holdUntil + fadeOut * 0.5 }
	var total: Double { formStart + formIn }

	func frame(at t: Double) -> SplashFrame {
		let ease = CubicBezier.easeOut
		var f = SplashFrame(logoOpacity: 0, logoScale: 1, formOpacity: 0, formOffset: 0)
		if t < holdUntil {
			let p = ease(t / fadeIn)
			f.logoOpacity = p
			f.logoScale = reduceMotion ? 1 : 0.96 + 0.04 * p
		} else {
			let p = ease((t - holdUntil) / fadeOut)
			f.logoOpacity = 1 - p
			// Exit the way it entered: back toward 0.96.
			f.logoScale = reduceMotion ? 1 : 1 - 0.04 * p
		}
		let q = ease((t - formStart) / formIn)
		f.formOpacity = t < formStart ? 0 : q
		f.formOffset = reduceMotion ? 0 : 6 * (1 - (t < formStart ? 0 : q))
		return f
	}
}

// MARK: - Model

@MainActor
final class LinkModel: ObservableObject {
	enum Phase: Equatable { case form, linking, linked(justNow: Bool) }

	@Published var phase: Phase
	@Published var authKey = ""
	@Published var error: String?
	@Published var splashDone: Bool
	let reduceMotion: Bool
	/// Offscreen renders show settled states (onAppear never fires offscreen).
	var isStaticRender = false
	var onLink: ((String) -> Void)?
	var onClose: (() -> Void)?
	@Published var runtime = RuntimeSummary(title: "Not linked", tone: .idle)
	@Published var launchAtLogin: SMAppService.Status = .notRegistered
	/// macOS is not showing the menu-bar item; the window is the fallback.
	@Published var menuBarHidden = false
	/// Non-production Hosted environment, shown as two lines.
	@Published var environmentBadge: EnvironmentBadge?
	/// What this Mac is linked as (from the pairing response); nil if unlinked.
	@Published var identity: LinkIdentity?
	var onRestart: (() -> Void)?
	var onQuit: (() -> Void)?
	var onToggleLaunchAtLogin: (() -> Void)?
	var onOpenMenuBarSettings: (() -> Void)?
	var onOpenLog: (() -> Void)?
	var onRelink: (() -> Void)?

	init(phase: Phase, showSplash: Bool, reduceMotion: Bool) {
		self.phase = phase
		self.splashDone = !showSplash
		self.reduceMotion = reduceMotion
	}

	var canSubmit: Bool { !authKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && phase == .form }

	func submit() {
		guard canSubmit else { return }
		withAnimation(.strongEaseOut(0.2)) { error = nil; phase = .linking }
		onLink?(authKey.trimmingCharacters(in: .whitespacesAndNewlines))
	}

	func linkFinished(_ outcome: RuntimeSupervisor.LinkOutcome) {
		switch outcome {
		case .linked:
			withAnimation(reduceMotion ? .easeOut(duration: 0.2) : .spring(response: 0.35, dampingFraction: 1)) {
				phase = .linked(justNow: true)
			}
		case .failed(let reason):
			withAnimation(.strongEaseOut(0.2)) {
				phase = .form
				error = Self.friendly(reason)
			}
		}
	}

	static func friendly(_ reason: String) -> String {
		let r = reason.lowercased()
		if r.contains("invalid") || r.contains("expired") || r.contains("401") || r.contains("not found") {
			return "That key didn’t work. It may have expired."
		}
		if r.contains("timed out") || r.contains("fetch") || r.contains("network") || r.contains("connect") {
			return "Couldn’t reach Cyrus. Check your connection."
		}
		return "Linking failed. Try again or use a new key."
	}

	func skipSplash() {
		guard !splashDone else { return }
		withAnimation(.strongEaseOut(0.18)) { splashDone = true }
	}
}

// MARK: - Styles

private extension Color {
	static let cyrusInk = Color(red: 0x11 / 255, green: 0x11 / 255, blue: 0x11 / 255)
	static let cyrusSuccess = Color(red: 0x33 / 255, green: 0xC7 / 255, blue: 0x66 / 255)
	static let cyrusError = Color(red: 0xD9 / 255, green: 0x33 / 255, blue: 0x33 / 255)
}

/// Neutral primary button (Hosted: #111111, inverted in dark mode). Press
/// feedback on pointer-down: scale 0.97 at 100 ms ease-out.
struct PrimaryButtonStyle: ButtonStyle {
	@Environment(\.colorScheme) private var scheme
	@Environment(\.isEnabled) private var isEnabled

	func makeBody(configuration: Configuration) -> some View {
		let fill: Color = scheme == .dark ? .white : .cyrusInk
		let ink: Color = scheme == .dark ? .black : .white
		configuration.label
			.font(.system(size: 13, weight: .semibold))
			.foregroundStyle(isEnabled ? ink : Color.secondary)
			.frame(maxWidth: .infinity, minHeight: 34)
			.background(
				RoundedRectangle(cornerRadius: 8, style: .continuous)
					.fill(isEnabled ? fill.opacity(configuration.isPressed ? 0.85 : 1) : Color.primary.opacity(0.07))
			)
			.scaleEffect(configuration.isPressed ? 0.97 : 1)
			.animation(.easeOut(duration: 0.1), value: configuration.isPressed)
			.contentShape(Rectangle())
	}
}

// MARK: - Views

struct LinkRootView: View {
	@ObservedObject var model: LinkModel
	/// Fixed splash time for offscreen renders; nil means live.
	var renderTime: Double?
	@State private var splashStart = Date()

	/// The window sizes itself to this view: fixed width, height from content
	/// (never less than `minHeight`). The environment badge is part of the
	/// layout flow above the content, so the two can never overlap (an
	/// overlay on a fixed-height window collided with taller linked states).
	static let width: CGFloat = 380
	static let minHeight: CGFloat = 460

	var body: some View {
		VStack(spacing: 0) {
			if let badge = model.environmentBadge, model.splashDone {
				EnvironmentBadgeView(badge: badge)
					.padding(.top, 36) // clears the transparent title bar's buttons
					.transition(.opacity)
			}
			ZStack {
				if !model.splashDone {
					if let t = renderTime {
						splash(SplashTiming(reduceMotion: model.reduceMotion).frame(at: t))
					} else {
						TimelineView(.animation) { ctx in
							let timing = SplashTiming(reduceMotion: model.reduceMotion)
							let t = ctx.date.timeIntervalSince(splashStart)
							splash(timing.frame(at: t))
								.onChange(of: t >= timing.total) { finished in
									if finished { model.splashDone = true }
								}
						}
					}
				} else {
					content.transition(.opacity)
				}
			}
			.frame(maxWidth: .infinity, maxHeight: .infinity)
			.padding(.top, model.environmentBadge != nil && model.splashDone ? 20 : 44)
			.padding(.bottom, 28)
		}
		.frame(width: Self.width)
		.frame(minHeight: Self.minHeight)
		.fixedSize(horizontal: false, vertical: true)
		.background(Color(nsColor: .windowBackgroundColor))
		.contentShape(Rectangle())
		.onTapGesture { model.skipSplash() }
	}

	private func splash(_ f: SplashFrame) -> some View {
		ZStack {
			CyrusMark()
				.fill(Color.primary)
				.frame(width: 72, height: 72)
				.scaleEffect(f.logoScale)
				.opacity(f.logoOpacity)
			content
				.opacity(f.formOpacity)
				.offset(y: f.formOffset)
				.allowsHitTesting(false)
		}
	}

	@ViewBuilder private var content: some View {
		switch model.phase {
		case .form, .linking: FormView(model: model)
		case .linked(let justNow): LinkedView(model: model, justNow: justNow)
		}
	}
}

struct FormView: View {
	@ObservedObject var model: LinkModel
	@FocusState private var focused: Bool
	@Environment(\.colorScheme) private var scheme

	private var linking: Bool { model.phase == .linking }

	var body: some View {
		VStack(spacing: 0) {
			CyrusMark().fill(Color.primary).frame(width: 36, height: 36)
				.padding(.bottom, 20)
			Text("Link this Mac")
				.font(.system(size: 20, weight: .semibold))
				.tracking(-0.3)
				.padding(.bottom, 6)
			Text("Paste the auth key from Cyrus → Devices.\nIt connects this Mac to your team.")
				.font(.system(size: 13))
				.foregroundStyle(.secondary)
				.multilineTextAlignment(.center)
				.lineSpacing(2)
				.padding(.bottom, 24)

			VStack(alignment: .leading, spacing: 8) {
				TextField("Paste auth key", text: $model.authKey)
					.textFieldStyle(.plain)
					.font(.system(size: 13, design: .monospaced))
					.focused($focused)
					.disabled(linking)
					.onSubmit { model.submit() }
					.padding(.horizontal, 11)
					.frame(height: 34)
					.background(
						RoundedRectangle(cornerRadius: 8, style: .continuous)
							.fill(Color(nsColor: .textBackgroundColor).opacity(linking ? 0.5 : 1))
					)
					.overlay(
						RoundedRectangle(cornerRadius: 8, style: .continuous)
							.strokeBorder(borderColor, lineWidth: 1)
					)
				Text(model.error ?? " ")
					.font(.system(size: 12))
					.foregroundStyle(Color.cyrusError)
					.fixedSize(horizontal: false, vertical: true)
					.frame(maxWidth: .infinity, minHeight: 16, alignment: .topLeading)
					.opacity(model.error == nil ? 0 : 1)
			}
			.padding(.bottom, 10)

			Button(action: model.submit) {
				HStack(spacing: 8) {
					if linking {
						ProgressView().controlSize(.small).scaleEffect(0.8)
							// Contrast against the inverted primary button.
							.environment(\.colorScheme, scheme == .dark ? .light : .dark)
						Text("Linking…")
					} else {
						Text("Link")
					}
				}
			}
			.buttonStyle(PrimaryButtonStyle())
			.disabled(!model.canSubmit && !linking)
			.keyboardShortcut(.defaultAction)

			Spacer().frame(height: 18)
			Link("Get an auth key ↗", destination: devicesURL)
				.font(.system(size: 12))
				.foregroundStyle(.secondary)
				.opacity(linking ? 0.4 : 1)
		}
		.padding(.horizontal, 44)
		.onAppear { focused = true }
	}

	private var borderColor: Color {
		if model.error != nil { return Color.cyrusError.opacity(0.6) }
		return focused ? Color.primary.opacity(0.35) : Color.primary.opacity(0.12)
	}

	/// The selected Hosted environment's Devices page (never production by
	/// default when staging or a preview is selected).
	private var devicesURL: URL {
		HostedEnvironment.current.appURL.appendingPathComponent("devices")
	}
}

struct LinkedView: View {
	@ObservedObject var model: LinkModel
	let justNow: Bool
	@State private var appeared = false
	private var shown: Bool { appeared || model.isStaticRender }
	/// Hosted rejected this Mac's pairing: never claim it is linked.
	private var revoked: Bool { model.identity?.status == .revoked }

	var body: some View {
		VStack(spacing: 0) {
			ZStack {
				Circle().fill((revoked ? Color.orange : Color.cyrusSuccess).opacity(0.12)).frame(width: 64, height: 64)
				Image(systemName: revoked ? "exclamationmark" : "checkmark")
					.font(.system(size: 24, weight: .semibold))
					.foregroundStyle(revoked ? Color.orange : Color.cyrusSuccess)
			}
			.scaleEffect(shown || model.reduceMotion ? 1 : 0.9)
			.opacity(shown ? 1 : 0)
			.padding(.bottom, 20)

			Text(revoked ? "This Mac is no longer linked" : "This Mac is linked")
				.font(.system(size: 20, weight: .semibold))
				.tracking(-0.3)
				.padding(.bottom, 6)
			Text(revoked
				? "Cyrus revoked this pairing.\nLink this Mac again to reconnect."
				: justNow
				? "You can close this window.\nRuntime status lives in the menu bar."
				: "Runtime status and controls\nalso live in the menu bar.")
				.font(.system(size: 13))
				.foregroundStyle(.secondary)
				.multilineTextAlignment(.center)
				.lineSpacing(2)
				.padding(.bottom, 20)

			if !revoked {
				IdentityRows(identity: model.identity)
					.padding(.bottom, 12)
			}

			RuntimeStatusRow(model: model)
				.padding(.bottom, 12)

			if model.menuBarHidden {
				MenuBarHiddenBanner(model: model)
					.padding(.bottom, 12)
			}

			Button(revoked ? "Link Again" : "Done") {
				if revoked { model.onRelink?() } else { model.onClose?() }
			}
				.buttonStyle(PrimaryButtonStyle())
				.keyboardShortcut(.defaultAction)
				.padding(.bottom, 10)

			Button("Quit Cyrus") { model.onQuit?() }
				.buttonStyle(.plain)
				.font(.system(size: 12))
				.foregroundStyle(.secondary)
		}
		.padding(.horizontal, 44)
		.onAppear {
			withAnimation(model.reduceMotion ? .easeOut(duration: 0.2) : .spring(response: 0.35, dampingFraction: 1)) {
				appeared = true
			}
		}
	}
}

/// Non-production Hosted environment, as two lines.
struct EnvironmentBadgeView: View {
	let badge: EnvironmentBadge

	var body: some View {
		VStack(spacing: 1) {
			Text(badge.title)
				.font(.system(size: 11, weight: .semibold))
			Text(badge.detail)
				.font(.system(size: 10))
				.lineLimit(1)
				.truncationMode(.middle)
		}
		.foregroundStyle(.orange)
		.padding(.horizontal, 12).padding(.vertical, 4)
		.background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(Color.orange.opacity(0.12)))
		// Hug the text; long preview hosts truncate in the middle instead.
		.frame(maxWidth: LinkRootView.width - 88)
		.accessibilityElement(children: .combine)
		.accessibilityLabel("Non-production Hosted environment: \(badge.title), \(badge.detail)")
	}
}

/// What this Mac is linked as, one fact per line.
struct IdentityRows: View {
	let identity: LinkIdentity?
	private let notReported = "Not reported by Cyrus"

	var body: some View {
		VStack(alignment: .leading, spacing: 6) {
			row("Type", identity?.typeLabel)
			if let detail = identity?.detail { row(detail.label, detail.value) }
		}
		.padding(12)
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(
			RoundedRectangle(cornerRadius: 8, style: .continuous)
				.fill(Color.primary.opacity(0.04))
		)
	}

	private enum Emphasis { case normal, warning }

	@ViewBuilder
	private func row(_ label: String, _ value: String?, emphasis: Emphasis = .normal) -> some View {
		HStack(alignment: .firstTextBaseline, spacing: 12) {
			Text(label)
				.font(.system(size: 12))
				.foregroundStyle(.secondary)
				.frame(width: 58, alignment: .leading)
			Text(value ?? notReported)
				.font(.system(size: 13, weight: value == nil ? .regular : .medium))
				.foregroundStyle(value == nil ? Color.secondary : (emphasis == .warning ? Color.orange : Color.primary))
				.lineLimit(1)
				.truncationMode(.middle)
				.textSelection(.enabled)
			Spacer(minLength: 0)
		}
	}
}

/// Live runtime status plus Launch at Login, so the window alone can operate
/// Cyrus when the menu-bar item is unavailable.
struct RuntimeStatusRow: View {
	@ObservedObject var model: LinkModel

	private var dotColor: Color {
		switch model.runtime.tone {
		case .healthy: return .cyrusSuccess
		case .warning: return .orange
		case .error: return .cyrusError
		case .working, .idle: return .secondary
		}
	}

	var body: some View {
		VStack(alignment: .leading, spacing: 10) {
			HStack(alignment: .firstTextBaseline, spacing: 8) {
				if model.runtime.tone == .working {
					ProgressView().controlSize(.small).scaleEffect(0.6).frame(width: 8, height: 8)
				} else {
					Circle().fill(dotColor).frame(width: 8, height: 8)
				}
				VStack(alignment: .leading, spacing: 2) {
					Text(model.runtime.title)
						.font(.system(size: 13, weight: .medium))
						.fixedSize(horizontal: false, vertical: true)
					if let detail = model.runtime.detail {
						Text(detail)
							.font(.system(size: 11))
							.foregroundStyle(.secondary)
							.fixedSize(horizontal: false, vertical: true)
					}
				}
				Spacer(minLength: 0)
				if model.runtime.tone == .error || model.runtime.tone == .warning {
					Button("Log") { model.onOpenLog?() }.buttonStyle(.link).font(.system(size: 11))
					Button("Retry") { model.onRestart?() }.buttonStyle(.link).font(.system(size: 11))
				}
			}
			Divider()
			Toggle(isOn: Binding(
				get: { model.launchAtLogin == .enabled || model.launchAtLogin == .requiresApproval },
				set: { _ in model.onToggleLaunchAtLogin?() }
			)) {
				VStack(alignment: .leading, spacing: 2) {
					Text("Launch Cyrus at Login").font(.system(size: 12))
					if model.launchAtLogin == .requiresApproval {
						Text("Approve it in System Settings › Login Items.")
							.font(.system(size: 11))
							.foregroundStyle(.secondary)
							.fixedSize(horizontal: false, vertical: true)
					}
				}
			}
			.toggleStyle(.checkbox)
		}
		.padding(12)
		.background(
			RoundedRectangle(cornerRadius: 8, style: .continuous)
				.fill(Color.primary.opacity(0.04))
		)
		.animation(.strongEaseOut(0.2), value: model.runtime)
	}
}

/// Shown when macOS is not displaying the menu-bar item.
struct MenuBarHiddenBanner: View {
	@ObservedObject var model: LinkModel

	var body: some View {
		HStack(alignment: .top, spacing: 8) {
			Image(systemName: "menubar.rectangle")
				.font(.system(size: 13))
				.foregroundStyle(.secondary)
			VStack(alignment: .leading, spacing: 4) {
				Text("macOS is hiding the menu bar icon.")
					.font(.system(size: 12, weight: .medium))
				Text("Allow Cyrus in Menu Bar settings. Reopen Cyrus any time to get back here.")
					.font(.system(size: 11))
					.foregroundStyle(.secondary)
					.fixedSize(horizontal: false, vertical: true)
				Button("Open Menu Bar Settings") { model.onOpenMenuBarSettings?() }
					.buttonStyle(.link)
					.font(.system(size: 11))
			}
			Spacer(minLength: 0)
		}
		.padding(12)
		.background(
			RoundedRectangle(cornerRadius: 8, style: .continuous)
				.strokeBorder(Color.orange.opacity(0.5), lineWidth: 1)
		)
	}
}

// MARK: - Window

@MainActor
final class LinkWindowController: NSObject, NSWindowDelegate {
	private var window: NSWindow?
	private var keyMonitor: Any?
	let model: LinkModel
	/// For QA evidence in the log: window shown (true) or closed (false).
	var onVisibilityChange: ((Bool) -> Void)?

	init(model: LinkModel) {
		self.model = model
		super.init()
		model.onClose = { [weak self] in self?.window?.performClose(nil) }
	}

	static func makeWindow(rootView: some View) -> NSWindow {
		let window = NSWindow(
			contentRect: NSRect(x: 0, y: 0, width: LinkRootView.width, height: LinkRootView.minHeight),
			styleMask: [.titled, .closable, .fullSizeContentView],
			backing: .buffered, defer: false)
		window.titlebarAppearsTransparent = true
		window.titleVisibility = .hidden
		window.isMovableByWindowBackground = true
		window.isReleasedWhenClosed = false
		window.title = "Cyrus"
		let host = NSHostingView(rootView: rootView)
		// The window follows the SwiftUI content's size (height grows with the
		// linked state's rows instead of clipping or overlapping).
		host.sizingOptions = [.intrinsicContentSize, .minSize, .maxSize]
		window.contentView = host
		return window
	}

	/// Shows the window. A fresh open replays the splash; reopening an
	/// already-open window just brings it forward.
	func show(splash: Bool) {
		if window == nil {
			model.splashDone = !splash
			let w = Self.makeWindow(rootView: LinkRootView(model: model))
			w.delegate = self
			w.center()
			window = w
			// Any key skips the splash (never lock out input).
			keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
				guard let self, !self.model.splashDone else { return event }
				self.model.skipSplash()
				return nil
			}
		}
		NSApp.activate(ignoringOtherApps: true)
		window?.makeKeyAndOrderFront(nil)
		onVisibilityChange?(true)
	}

	/// Closing only hides the window; Cyrus keeps running.
	func windowWillClose(_ notification: Notification) {
		if let keyMonitor { NSEvent.removeMonitor(keyMonitor) }
		keyMonitor = nil
		window = nil
		if case .linked = model.phase { model.phase = .linked(justNow: false) }
		onVisibilityChange?(false)
	}
}

// MARK: - Offscreen renders (evidence when no GUI session is available)

/// Renders the real views into PNGs via an offscreen, never-shown NSWindow.
/// These are renders of the actual view code, not screenshots of a running
/// app: no window server session is involved, the window is never key (so
/// system controls draw in their inactive style), and animations are sampled
/// from the same timing function the live view uses.
@MainActor
enum StateRenderer {
	static func render<V: View>(_ view: V, appearance: NSAppearance.Name, to url: URL, scale: CGFloat = 2) {
		let window = LinkWindowController.makeWindow(rootView: view)
		window.appearance = NSAppearance(named: appearance)
		let host = window.contentView!
		host.layoutSubtreeIfNeeded()
		// Size like the live window: to the content's fitting size.
		window.setContentSize(host.fittingSize)
		host.layoutSubtreeIfNeeded()
		let size = host.bounds.size
		let rep = NSBitmapImageRep(
			bitmapDataPlanes: nil, pixelsWide: Int(size.width * scale), pixelsHigh: Int(size.height * scale),
			bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
			colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
		rep.size = size
		NSAppearance(named: appearance)!.performAsCurrentDrawingAppearance {
			host.cacheDisplay(in: host.bounds, to: rep)
		}
		try? rep.representation(using: .png, properties: [:])?.write(to: url)
	}

	static func run(outDir: String) {
		let dir = URL(fileURLWithPath: outDir, isDirectory: true)
		try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
		for (name, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
			func state(_ file: String, _ configure: (LinkModel) -> Void) {
				let model = LinkModel(phase: .form, showSplash: false, reduceMotion: false)
				model.isStaticRender = true
				configure(model)
				render(LinkRootView(model: model), appearance: appearance,
					to: dir.appendingPathComponent("\(name)-\(file).png"))
			}
			state("1-form-empty") { _ in }
			state("2-form-filled") { $0.authKey = "cysk_4f9c2e81b7d0a6e3" }
			state("3-linking") { $0.authKey = "cysk_4f9c2e81b7d0a6e3"; $0.phase = .linking }
			state("4-error") { $0.authKey = "cysk_expired_example"; $0.error = LinkModel.friendly("Invalid auth key") }
			state("5-linked-starting") {
				$0.phase = .linked(justNow: true)
				$0.identity = LinkIdentity(status: .current, kind: "personal", ownerEmail: "owner@example.com", workspaceName: "Fixture Workspace", isFixture: true)
				$0.runtime = RuntimeSummary(.starting(pid: 1), linked: true)
			}
			state("6-linked-running") {
				$0.phase = .linked(justNow: true)
				$0.identity = LinkIdentity(status: .current, kind: "shared", workspaceName: "Fixture Workspace", isFixture: true)
				$0.runtime = RuntimeSummary(.ready(pid: 1), linked: true)
				$0.launchAtLogin = .enabled
			}
			state("7-restarting") {
				$0.phase = .linked(justNow: false)
				$0.runtime = RuntimeSummary(.restarting(attempt: 2, reason: "Cloudflare tunnel failed to start: Tunnel process exited with code 255"), linked: true)
			}
			state("8-blocked-duplicate") {
				$0.phase = .linked(justNow: false)
				$0.runtime = RuntimeSummary(.blocked("This team’s connection is already running in Cyrus from Terminal (npm) (pid 4242). Stop it first."), linked: true)
			}
			state("9-failed") {
				$0.phase = .linked(justNow: false)
				$0.runtime = RuntimeSummary(.failed("Cloudflare tunnel failed to start: Tunnel process exited with code 255"), linked: true)
			}
			state("11-staging-form") {
				$0.environmentBadge = HostedEnvironment.staging.badge
			}
			// Worst case for layout: non-production badge + linked + all identity
			// rows + a status with detail + the hidden-menu-bar banner.
			state("14-staging-linked-worst-case") {
				$0.phase = .linked(justNow: true)
				$0.environmentBadge = HostedEnvironment.staging.badge
				$0.identity = LinkIdentity(status: .current, kind: "personal", ownerEmail: "owner@example.com", workspaceName: "Fixture Workspace", isFixture: true)
				$0.runtime = RuntimeSummary(.restarting(attempt: 2, reason: "Cloudflare tunnel failed to start"), linked: true)
				$0.launchAtLogin = .requiresApproval
				$0.menuBarHidden = true
			}
			state("15-staging-linked-typical") {
				$0.phase = .linked(justNow: true)
				$0.environmentBadge = HostedEnvironment.staging.badge
				$0.identity = LinkIdentity(status: .current, kind: "personal", ownerEmail: "owner@example.com", workspaceName: "Fixture Workspace", isFixture: true)
				$0.runtime = RuntimeSummary(.ready(pid: 1), linked: true)
			}
			state("16-long-preview-url") {
				$0.phase = .linked(justNow: true)
				$0.environmentBadge = HostedEnvironment.custom(URL(string: "https://cyrus-preview-cypack-1682-macos-app-device-linking-identity.vercel.app")!).badge
				$0.identity = LinkIdentity(status: .current, kind: "shared", workspaceName: "Fixture Workspace", isFixture: true)
				$0.runtime = RuntimeSummary(.ready(pid: 1), linked: true)
			}
			state("17-custom-linked-banner") {
				$0.phase = .linked(justNow: true)
				$0.environmentBadge = HostedEnvironment.custom(URL(string: "https://cyrus-preview-my-branch.vercel.app")!).badge
				$0.identity = LinkIdentity(status: .current, kind: "personal", ownerEmail: "owner@example.com", workspaceName: "Fixture Workspace", isFixture: true)
				$0.runtime = RuntimeSummary(.ready(pid: 1), linked: true)
				$0.menuBarHidden = true
			}
			state("18-staging-linked-banner") {
				$0.phase = .linked(justNow: true)
				$0.environmentBadge = HostedEnvironment.staging.badge
				$0.identity = LinkIdentity(status: .current, kind: "personal", ownerEmail: "owner@example.com", workspaceName: "Fixture Workspace", isFixture: true)
				$0.runtime = RuntimeSummary(.ready(pid: 1), linked: true)
				$0.menuBarHidden = true
			}
			state("19-personal-email-not-reported") {
				$0.phase = .linked(justNow: false)
				$0.runtime = RuntimeSummary(.ready(pid: 1), linked: true)
				$0.identity = LinkIdentity(status: .current, kind: "personal", workspaceName: "Fixture Workspace")
			}
			state("20-pairing-revoked") {
				$0.phase = .linked(justNow: false)
				$0.runtime = RuntimeSummary(.stopped, linked: true)
				$0.identity = LinkIdentity(status: .revoked)
			}
			state("13-linked-kind-not-reported") {
				$0.phase = .linked(justNow: false)
				$0.runtime = RuntimeSummary(.ready(pid: 1), linked: true)
				$0.identity = LinkIdentity()
			}
			state("12-preview-linked") {
				$0.phase = .linked(justNow: true)
				$0.identity = LinkIdentity(status: .current, kind: "personal", ownerEmail: "owner@example.com", workspaceName: "Fixture Workspace", isFixture: true)
				$0.runtime = RuntimeSummary(.ready(pid: 1), linked: true)
				$0.environmentBadge = HostedEnvironment.custom(URL(string: "https://cyrus-preview-my-branch.vercel.app")!).badge
			}
			state("10-menubar-hidden") {
				$0.phase = .linked(justNow: false)
				$0.runtime = RuntimeSummary(.ready(pid: 1), linked: true)
				$0.menuBarHidden = true
				$0.launchAtLogin = .requiresApproval
			}

			// Splash frame strips, sampled from the live timing function.
			for reduce in [false, true] {
				let timing = SplashTiming(reduceMotion: reduce)
				let steps = 16
				for i in 0...steps {
					let t = timing.total * Double(i) / Double(steps)
					let model = LinkModel(phase: .form, showSplash: true, reduceMotion: reduce)
					let label = String(format: "%04d", Int((t * 1000).rounded()))
					render(LinkRootView(model: model, renderTime: t), appearance: appearance,
						to: dir.appendingPathComponent("\(name)-splash\(reduce ? "-reduced" : "")-t\(label)ms.png"), scale: 1)
				}
			}
		}
		// Menu-bar icon (template image) composited on light and dark bars.
		let icon = cyrusMenuBarImage(pointSize: 16)
		let bar = NSImage(size: NSSize(width: 120, height: 24), flipped: false) { rect in
			NSColor(white: 0.93, alpha: 1).setFill(); NSRect(x: 0, y: 0, width: 60, height: 24).fill()
			NSColor(white: 0.13, alpha: 1).setFill(); NSRect(x: 60, y: 0, width: 60, height: 24).fill()
			for (x, color) in [(22.0, NSColor.black), (82.0, NSColor.white)] {
				let tinted = NSImage(size: icon.size, flipped: false) { r in
					icon.draw(in: r); color.set(); r.fill(using: .sourceAtop); return true
				}
				tinted.draw(in: NSRect(x: x, y: 4, width: 16, height: 16))
			}
			return true
		}
		let rep = NSBitmapImageRep(
			bitmapDataPlanes: nil, pixelsWide: 480, pixelsHigh: 96, bitsPerSample: 8, samplesPerPixel: 4,
			hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
		rep.size = bar.size
		NSGraphicsContext.saveGraphicsState()
		NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
		bar.draw(in: NSRect(origin: .zero, size: bar.size))
		NSGraphicsContext.restoreGraphicsState()
		try? rep.representation(using: .png, properties: [:])?.write(to: dir.appendingPathComponent("menubar-icon.png"))
		print("rendered to \(dir.path)")
	}
}
