import SwiftUI
import UIKit

/// Drives one hold: the fill follows the shared display link linearly; release returns it from
/// where it is over `motion.fastMs`; completion fires one success haptic, prepared at touch-down.
final class KitHoldDriver: ObservableObject {
    @Published private(set) var progress: CGFloat = 0
    @Published private(set) var phase: HoldPhase = .idle

    private var token: UUID?
    private var start: CFTimeInterval = 0
    private var duration: CFTimeInterval = 1
    private var onDone: (() -> Void)?
    private let haptic = UINotificationFeedbackGenerator()

    func begin(durationMs: Int, onDone: @escaping () -> Void) {
        guard phase == .idle else { return }
        haptic.prepare()
        self.onDone = onDone
        duration = KitMotion.seconds(durationMs)
        start = CACurrentMediaTime()
        phase = .holding
        set(progress: 0.002) // visible in the same frame as the touch
        token = KitFrameClock.shared.add { [weak self] now in self?.tick(now) }
    }

    private func tick(_ now: CFTimeInterval) {
        guard phase == .holding else { return }
        let k = KitLogic.holdProgress(elapsed: now - start, duration: duration)
        set(progress: CGFloat(k))
        if k >= 1 { finish() }
    }

    private func set(progress value: CGFloat) {
        var t = Transaction()
        t.disablesAnimations = true
        withTransaction(t) { progress = value }
    }

    private func stopClock() {
        if let token { KitFrameClock.shared.remove(token) }
        token = nil
    }

    private func finish() {
        stopClock()
        phase = .done
        haptic.notificationOccurred(.success)
        let done = onDone
        onDone = nil
        done?()
    }

    /// Released early, slid off or interrupted: back to empty from where the fill is.
    func cancel() {
        guard phase == .holding else { return }
        stopClock()
        phase = .idle
        onDone = nil
        withAnimation(KitMotion.fast) { progress = 0 }
    }

    /// Back to idle after a hand-off, ready for another hold.
    func reset() {
        stopClock()
        phase = .idle
        set(progress: 0)
    }

    deinit {
        if let token { KitFrameClock.shared.remove(token) }
    }
}

/// The hold button as drawn: ink (stop on danger), the fill from the leading edge in the "you"
/// colour (ink on danger), and the pass colour with a check when done.
public struct HoldFace: View {
    let labels: HoldLabels
    let phase: HoldPhase
    let progress: CGFloat
    let danger: Bool

    public init(_ verb: HoldVerb, object: String, phase: HoldPhase = .idle, progress: CGFloat = 0, danger: Bool = false, anyway: Bool = false, done: String = "Opening wallet") {
        self.labels = KitLogic.holdLabels(verb, object: object, anyway: anyway, done: done)
        self.phase = phase
        self.progress = progress
        self.danger = danger
    }

    init(labels: HoldLabels, phase: HoldPhase, progress: CGFloat, danger: Bool) {
        self.labels = labels
        self.phase = phase
        self.progress = progress
        self.danger = danger
    }

    public var body: some View {
        let shape = RoundedRectangle(cornerRadius: OSRadius.sm, style: .continuous)
        let base = phase == .done ? OSColor.Verdict.pass : (danger ? OSColor.Verdict.stop : OSColor.Text.primary)
        let text = phase == .holding ? labels.holding : (phase == .done ? labels.done : labels.idle)
        ZStack(alignment: .leading) {
            base
            (danger ? OSColor.Text.primary : OSColor.You.base)
                .scaleEffect(x: max(0, min(1, progress)), y: 1, anchor: .leading)
                .opacity(phase == .done ? 0 : 1)
            HStack(spacing: OSSpace.step2) {
                KitGlyphView(phase == .done ? .check : .dart, size: OSLayout.iconSmall)
                Text(text)
                    .kitText(OSType.button)
                    .lineLimit(1)
            }
            .foregroundColor(OSColor.Text.inverse)
            .frame(maxWidth: .infinity)
        }
        .frame(maxWidth: .infinity)
        .frame(height: OSLayout.controlHeight)
        .clipShape(shape)
        .contentShape(shape)
    }
}

/// Hold to confirm. A touch-down starts the fill in the same frame; it runs linearly over
/// `motion.holdToConfirmMs` (`motion.holdToConfirmLongMs` for reject and after an acknowledgement).
/// Lifting early or sliding off returns the fill from where it is. While the finger is down the
/// sheet's interactive dismiss is off. Never a confirm dialog on top of a hold.
public struct HoldToConfirm: View {
    let verb: HoldVerb
    let object: String
    let long: Bool?
    let danger: Bool
    let anyway: Bool
    let done: String
    let testId: String?
    let onConfirm: () -> Void

    @StateObject private var driver = KitHoldDriver()
    @State private var touching = false
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.scenePhase) private var scenePhase

    /// - Parameters:
    ///   - object: the object in the accessible name, "proposal 3".
    ///   - long: the long hold; defaults to long for reject only.
    ///   - done: the label once the hold completes, "Opening Phantom".
    public init(_ verb: HoldVerb, object: String, long: Bool? = nil, danger: Bool = false, anyway: Bool = false, done: String = "Opening wallet", testId: String? = nil, onConfirm: @escaping () -> Void) {
        self.verb = verb
        self.object = object
        self.long = long
        self.danger = danger
        self.anyway = anyway
        self.done = done
        self.testId = testId
        self.onConfirm = onConfirm
    }

    public var body: some View {
        let labels = KitLogic.holdLabels(verb, object: object, anyway: anyway, done: done)
        HoldFace(labels: labels, phase: driver.phase, progress: driver.progress, danger: danger)
            .opacity(isEnabled ? 1 : kitDisabledOpacity)
            .overlay(
                GeometryReader { geo in
                    Color.clear
                        .contentShape(Rectangle())
                        .gesture(press(in: geo.size))
                }
            )
            .allowsHitTesting(isEnabled && driver.phase != .done)
            .interactiveDismissDisabled(driver.phase == .holding)
            .preference(key: KitHoldActiveKey.self, value: driver.phase == .holding)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(labels.accessible)
            .accessibilityValue(driver.phase == .holding ? labels.holding : (driver.phase == .done ? labels.done : ""))
            .accessibilityAddTraits(.isButton)
            .kitTestId(testId)
            .onChange(of: isEnabled) { enabled in
                if !enabled { driver.cancel() }
            }
            .onChange(of: scenePhase) { phase in
                if phase != .active { driver.cancel() }
            }
    }

    private func press(in size: CGSize) -> some Gesture {
        DragGesture(minimumDistance: 0, coordinateSpace: .local)
            .onChanged { value in
                let inside = CGRect(origin: .zero, size: size).contains(value.location)
                if !touching {
                    touching = true
                    if inside {
                        driver.begin(durationMs: KitLogic.holdMs(verb, long: long), onDone: onConfirm)
                    }
                } else if !inside {
                    driver.cancel()
                }
            }
            .onEnded { _ in
                touching = false
                driver.cancel()
            }
    }
}

/// True while a finger holds a hold button inside the view; the kit sheet turns its drag off.
struct KitHoldActiveKey: PreferenceKey {
    static let defaultValue = false

    static func reduce(value: inout Bool, nextValue: () -> Bool) {
        value = value || nextValue()
    }
}

/// A checkbox row in the stop colour above the hold. Until it is checked the hold is disabled and
/// reads "Hold to approve anyway"; after it, the hold runs the long duration.
public struct AckGate: View {
    let verb: HoldVerb
    let object: String
    let danger: Bool
    let done: String
    let testId: String?
    let onConfirm: () -> Void
    @State private var checked: Bool

    public init(_ verb: HoldVerb, object: String, danger: Bool = false, done: String = "Opening wallet", checked: Bool = false, testId: String? = nil, onConfirm: @escaping () -> Void) {
        self.verb = verb
        self.object = object
        self.danger = danger
        self.done = done
        self.testId = testId
        self.onConfirm = onConfirm
        _checked = State(initialValue: checked)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: OSSpace.step3) {
            Button {
                checked.toggle()
            } label: {
                HStack(spacing: OSSpace.step3) {
                    let box = RoundedRectangle(cornerRadius: OSRadius.sm, style: .continuous)
                    ZStack {
                        box.fill(checked ? OSColor.Verdict.stop : OSColor.Surface.raised)
                        box.strokeBorder(OSColor.Verdict.stop, lineWidth: OSStroke.emphasis)
                        if checked {
                            KitGlyphView(.check, size: OSLayout.iconSmall)
                                .foregroundColor(OSColor.Text.inverse)
                        }
                    }
                    .frame(width: OSLayout.icon, height: OSLayout.icon)
                    Text("I read the warning above")
                        .kitText(OSType.body)
                        .foregroundColor(OSColor.Text.primary)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                }
                .frame(minHeight: OSLayout.touchTargetIos)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(checked ? .isSelected : [])
            .kitTestId(testId.map { "\($0)-ack" })

            HoldToConfirm(verb, object: object, long: true, danger: danger, anyway: true, done: done, testId: testId.map { "\($0)-hold" }, onConfirm: onConfirm)
                .disabled(!checked)
        }
        .kitTestId(testId)
    }
}

/// Why nothing can be signed. Neither reason can be acknowledged.
public enum NothingReason: Sendable {
    case endpoints, executeCheck

    /// What happened, then the consequence.
    var lines: (String, String) {
        switch self {
        case .endpoints: return ("Endpoints disagree.", "Nothing to sign.")
        case .executeCheck: return ("Execute check failed.", "Nothing to sign.")
        }
    }

    var text: String { "\(lines.0) \(lines.1)" }
}

/// Replaces the hold when the reason cannot be acknowledged: a neutral block, one line.
public struct NothingToSign: View {
    let reason: NothingReason
    let testId: String?

    public init(_ reason: NothingReason, testId: String? = nil) {
        self.reason = reason
        self.testId = testId
    }

    public var body: some View {
        HStack(spacing: OSSpace.step2) {
            KitGlyphView(.x, size: OSLayout.iconSmall)
                .foregroundColor(OSColor.Verdict.stop)
            // One line; at large type sizes two explicit rows, never a break inside a sentence.
            ViewThatFits(in: .horizontal) {
                Text(reason.text).lineLimit(1)
                VStack(spacing: 0) {
                    Text(reason.lines.0)
                    Text(reason.lines.1)
                }
                .multilineTextAlignment(.center)
            }
            .kitText(OSType.label)
            .foregroundColor(OSColor.Text.primary)
        }
        .padding(.horizontal, OSSpace.step4)
        .frame(maxWidth: .infinity, minHeight: OSLayout.controlHeight)
        .background(RoundedRectangle(cornerRadius: OSRadius.sm, style: .continuous).fill(OSColor.Surface.sunken))
        .accessibilityElement(children: .combine)
        .kitTestId(testId)
    }
}
