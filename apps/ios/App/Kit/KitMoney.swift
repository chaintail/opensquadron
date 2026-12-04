import SwiftUI
import UIKit

/// "$319.53". A signed change takes the up colour when positive and ink when negative; the sign
/// says it, so colour is never the only signal. Values that are not exact decimals show nothing.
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
            .foregroundColor(direction > 0 ? OSColor.Pnl.up : (direction < 0 ? OSColor.Pnl.down : OSColor.Text.primary))
            .lineLimit(1)
            .fixedSize()
            .kitTestId(testId)
    }
}

/// The one hero figure of a screen: "$" and cents in the muted colour, cents at half size.
public struct MoneyDisplay: View {
    let value: String
    let rounding: KitRounding
    let testId: String?
    @Environment(\.kitNarrow) private var narrow

    public init(_ value: String, rounding: KitRounding, testId: String? = nil) {
        self.value = value
        self.rounding = rounding
        self.testId = testId
    }

    public var body: some View {
        let parts = try? KitNumber.usdParts(value, rounding)
        let role = OSType.display
        let half = KitType.baseSize(role, narrow: narrow) / 2
        HStack(alignment: .firstTextBaseline, spacing: 0) {
            if let parts {
                if !parts.sign.isEmpty { Text(parts.sign).kitText(role, numeric: true) }
                Text(parts.symbol).kitText(role, numeric: true).foregroundColor(OSColor.Text.muted)
                Text(parts.whole).kitText(role, numeric: true).foregroundColor(OSColor.Text.primary)
                Text(parts.cents).kitText(role, numeric: true, size: half).foregroundColor(OSColor.Text.muted)
            }
        }
        .lineLimit(1)
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel((try? KitNumber.usd(value, rounding)) ?? "")
        .kitTestId(testId)
    }
}

/// A formatted value that updates in place. When `value` (the exact figure behind it) changes, the
/// digits take the up or down colour with a soft wash that fades over `motion.highlightMs`; nothing
/// moves and the value stays readable. Nothing tints on first render.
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
        let tintColor = up ? OSColor.Pnl.up : OSColor.Pnl.down
        let wash = up ? OSColor.Verdict.passWash : OSColor.Verdict.stopWash
        ZStack {
            Text(text).foregroundColor(OSColor.Text.primary)
            Text(text).foregroundColor(tintColor).opacity(tint)
        }
        .kitText(role, numeric: true)
        .lineLimit(1)
        .fixedSize()
        .background(RoundedRectangle(cornerRadius: OSStroke.indicator, style: .continuous).fill(wash).opacity(tint).padding(.horizontal, -OSStroke.focus))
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

/// A key or signature in mono, short "5Fq2…Wd8K" or full and wrapping anywhere, with a copy button.
/// On copy the glyph turns to a check for `motion.highlightMs`.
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

    public var body: some View {
        HStack(alignment: full ? .top : .center, spacing: OSSpace.step1) {
            Text(full ? value : KitTime.shortKey(value))
                .kitText(OSType.identifier, numeric: true)
                .foregroundColor(OSColor.Text.primary)
                .lineLimit(full ? nil : 1)
                .fixedSize(horizontal: !full, vertical: full)
                .textSelection(.enabled)
                .accessibilityLabel(full ? value : KitTime.shortKey(value))
            Button {
                UIPasteboard.general.string = value
                copied = true
                DispatchQueue.main.asyncAfter(deadline: .now() + KitMotion.seconds(OSMotion.highlightMs)) {
                    copied = false
                }
            } label: {
                KitGlyphView(copied ? .check : .copy, size: OSLayout.iconSmall)
                    .foregroundColor(copied ? OSColor.Verdict.pass : OSColor.Icon.muted)
                    .frame(width: OSLayout.touchTargetIos, height: OSLayout.touchTargetIos)
                    .contentShape(Rectangle())
            }
            .buttonStyle(KitPressStyle())
            .padding(.vertical, -(OSLayout.touchTargetIos - OSLayout.iconSmall) / 2)
            .accessibilityLabel(copied ? "Copied" : "Copy")
        }
        .kitTestId(testId)
    }
}
