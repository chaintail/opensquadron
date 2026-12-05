import SwiftUI
import UIKit

/// Drives one hold: the fill follows the shared display link linearly; release returns it from
/// where it is; completion fires one success haptic, prepared at touch-down.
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

    /// Completes immediately for assistive technology (VoiceOver / Switch Control accessibility action).
    func completeImmediately(onDone: @escaping () -> Void) {
        guard phase == .idle else { return }
        self.onDone = onDone
        set(progress: 1)
        finish()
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

    /// Released early, slid off or interrupted: returns to empty from where the fill is.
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

/// Prominent button face whose fill advances across the button during a hold.
public struct HoldFace: View {
    let labels: HoldLabels
    let phase: HoldPhase
    let progress: CGFloat
    let danger: Bool
    @Environment(\.isEnabled) private var isEnabled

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

    private var tint: Color {
        danger ? .red : .accentColor
    }

    private var labelText: String {
        switch phase {
        case .idle: return labels.idle
        case .holding: return labels.holding
        case .done: return labels.done
        }
    }

    public var body: some View {
        let shape = Capsule()
        let clamped = max(0, min(1, progress))
        Group {
            if !isEnabled && phase == .idle {
                Text(labelText)
                    .font(.headline)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .frame(maxWidth: .infinity, minHeight: 50)
                    .background(Color(.tertiarySystemFill), in: shape)
            } else if phase == .done {
                HStack(spacing: 6) {
                    Image(systemName: "checkmark")
                        .font(.headline)
                    Text(labelText)
                        .font(.headline)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity, minHeight: 50)
                .background(Color.green, in: shape)
            } else if phase == .holding {
                Text(labelText)
                    .font(.headline)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                    .foregroundStyle(.primary)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .frame(maxWidth: .infinity, minHeight: 50)
                    .background(tint.opacity(0.18), in: shape)
                    .overlay {
                        Text(labelText)
                            .font(.headline)
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                            .foregroundStyle(.white)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 12)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .background(tint, in: shape)
                            .mask {
                                GeometryReader { geo in
                                    Rectangle()
                                        .frame(width: geo.size.width * clamped)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                    }
            } else {
                Text(labelText)
                    .font(.headline)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                    .foregroundStyle(.white)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .frame(maxWidth: .infinity, minHeight: 50)
                    .background(tint, in: shape)
            }
        }
        .clipShape(shape)
        .contentShape(shape)
    }
}

/// Hold to confirm. Touch-down begins the advancing fill in the same frame; lifting early or
/// sliding off cancels it; completion fires a success haptic. While held, sheet interactive
/// dismiss is disabled. Exposes an accessibility action for assistive technologies.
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
            .accessibilityAction {
                guard isEnabled, driver.phase == .idle else { return }
                driver.completeImmediately(onDone: onConfirm)
            }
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

/// True while a finger holds a hold button inside the view; the kit sheet disables drag dismiss.
struct KitHoldActiveKey: PreferenceKey {
    static let defaultValue = false

    static func reduce(value: inout Bool, nextValue: () -> Bool) {
        value = value || nextValue()
    }
}

/// A stock toggle acknowledging the warning above the hold. Until turned on, the hold stays
/// disabled; once enabled, the hold runs the extended duration.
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
        VStack(alignment: .leading, spacing: 12) {
            Toggle(isOn: $checked) {
                Text("I read the warning above")
                    .font(.body)
                    .foregroundStyle(.primary)
            }
            .tint(.red)
            .frame(minHeight: 44)
            .kitTestId(testId.map { "\($0)-ack" })

            HoldToConfirm(verb, object: object, long: true, danger: danger, anyway: true, done: done, testId: testId.map { "\($0)-hold" }, onConfirm: onConfirm)
                .disabled(!checked)
        }
        .kitTestId(testId)
    }
}

/// Why nothing can be signed. None of these reasons can be acknowledged.
public enum NothingReason: Sendable {
    case endpoints, executeCheck, unknownInstruction

    /// What happened, then the consequence.
    var lines: (String, String) {
        switch self {
        case .endpoints: return ("Endpoints disagree.", "Nothing to sign.")
        case .executeCheck: return ("Execute check failed.", "Nothing to sign.")
        case .unknownInstruction: return ("Unknown instruction.", "Cannot approve or execute.")
        }
    }

    var text: String { "\(lines.0) \(lines.1)" }
}

/// Replaces the hold when signing is blocked and cannot be acknowledged.
public struct NothingToSign: View {
    let reason: NothingReason
    let testId: String?

    public init(_ reason: NothingReason, testId: String? = nil) {
        self.reason = reason
        self.testId = testId
    }

    public var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "xmark.octagon.fill")
                .foregroundStyle(.red)
            // One line; at large type sizes two explicit rows, never breaking mid-sentence.
            ViewThatFits(in: .horizontal) {
                Text(reason.text).lineLimit(1)
                VStack(spacing: 0) {
                    Text(reason.lines.0)
                    Text(reason.lines.1)
                }
                .multilineTextAlignment(.center)
            }
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(.primary)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, minHeight: 50)
        .background(Color.red.opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .accessibilityElement(children: .combine)
        .kitTestId(testId)
    }
}
