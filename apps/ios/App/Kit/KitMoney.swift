import SwiftUI
import UIKit

/// "$319.53". A signed change takes `.green` when positive and `.red` when negative; the sign
/// always accompanies the colour. Values that are not exact decimals show nothing.
public struct MoneyText: View {
    let value: String
    let rounding: KitRounding
    let signed: Bool
    let role: OSTypeRole
    let testId: String?

    public init(_ value: String, rounding: KitRounding, signed: Bool = false, role: OSTypeRole = OSType.body, testId: String? = nil) {
        self.value = value
        self.rounding = rounding
        self.signed = signed
        self.role = role
        self.testId = testId
    }

    public var body: some View {
        let text = (try? KitNumber.usd(value, rounding, sign: signed ? .always : .negative)) ?? ""
        let direction = signed ? ((try? KitNumber.compare(value, "0")) ?? 0) : 0
        Text(text)
            .kitText(role, numeric: true)
            .foregroundStyle(direction > 0 ? Color.green : (direction < 0 ? Color.red : Color.primary))
            .lineLimit(1)
            .fixedSize()
            .kitTestId(testId)
    }
}

/// The hero figure of a screen: `.largeTitle` bold for whole dollars and `.title2` for cents,
/// with `.monospacedDigit()`.
public struct MoneyDisplay: View {
    let value: String
    let rounding: KitRounding
    let testId: String?

    public init(_ value: String, rounding: KitRounding, testId: String? = nil) {
        self.value = value
        self.rounding = rounding
        self.testId = testId
    }

    public var body: some View {
        let parts = try? KitNumber.usdParts(value, rounding)
        HStack(alignment: .firstTextBaseline, spacing: 0) {
            if let parts {
                if !parts.sign.isEmpty {
                    Text(parts.sign)
                        .font(.largeTitle.weight(.bold).monospacedDigit())
                        .foregroundStyle(.primary)
                }
                Text(parts.symbol)
                    .font(.largeTitle.weight(.bold).monospacedDigit())
                    .foregroundStyle(.secondary)
                Text(parts.whole)
                    .font(.largeTitle.weight(.bold).monospacedDigit())
                    .foregroundStyle(.primary)
                Text(parts.cents)
                    .font(.title2.weight(.semibold).monospacedDigit())
                    .foregroundStyle(.secondary)
            }
        }
        .lineLimit(1)
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel((try? KitNumber.usd(value, rounding)) ?? "")
        .kitTestId(testId)
    }
}

/// A formatted value that updates in place. When `value` changes, the digits briefly tint green
/// or red with a soft wash that fades out; nothing moves and nothing tints on first render.
public struct LiveValue: View {
    let value: String
    let text: String
    let role: OSTypeRole
    let testId: String?
    @State private var previous: String
    @State private var up = true
    @State private var tint: Double = 0

    public init(_ text: String, value: String, role: OSTypeRole = OSType.body, testId: String? = nil) {
        self.text = text
        self.value = value
        self.role = role
        self.testId = testId
        _previous = State(initialValue: value)
    }

    public var body: some View {
        let tintColor: Color = up ? .green : .red
        ZStack {
            Text(text).foregroundStyle(.primary)
            Text(text).foregroundStyle(tintColor).opacity(tint)
        }
        .kitText(role, numeric: true)
        .lineLimit(1)
        .fixedSize()
        .background(
            RoundedRectangle(cornerRadius: 4, style: .continuous)
                .fill(tintColor.opacity(0.15 * tint))
                .padding(.horizontal, -4)
        )
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(text)
        .kitTestId(testId)
        .onChange(of: value) { next in
            let order = (try? KitNumber.compare(next, previous)) ?? 0
            previous = next
            guard order != 0 else { return }
            up = order > 0
            var t = Transaction()
            t.disablesAnimations = true
            withTransaction(t) { tint = 1 }
            withAnimation(KitMotion.highlight) { tint = 0 }
        }
    }
}

/// A key or signature in the system monospaced font, short "5Fq2…Wd8K" or full, with a 44 pt copy button.
public struct KeyText: View {
    let value: String
    let full: Bool
    let testId: String?
    @State private var copied = false

    public init(_ value: String, full: Bool = false, testId: String? = nil) {
        self.value = value
        self.full = full
        self.testId = testId
    }

    private var displayKey: String {
        guard full else { return KitTime.shortKey(value) }
        // Zero-width spaces allow wrapping at any character without inserting a hyphen into a key.
        return value.map(String.init).joined(separator: "\u{200B}")
    }

    public var body: some View {
        HStack(alignment: full ? .top : .center, spacing: 4) {
            Text(displayKey)
                .kitText(OSType.identifier, numeric: true)
                .foregroundStyle(.primary)
                .lineLimit(full ? nil : 1)
                .fixedSize(horizontal: !full, vertical: full)
                .textSelection(.enabled)
                .accessibilityLabel(full ? value : KitTime.shortKey(value))
            Button {
                UIPasteboard.general.string = value
                copied = true
                DispatchQueue.main.asyncAfter(deadline: .now() + KitMotion.seconds(KitMotion.highlightDurationMs)) {
                    copied = false
                }
            } label: {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(copied ? Color.green : Color.secondary)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copied ? "Copied" : "Copy")
        }
        .kitTestId(testId)
    }
}
