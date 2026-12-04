import SwiftUI

/// One segment: its value, its label and an optional count in mono.
public struct KitSegmentOption<Value: Hashable>: Identifiable {
    public let value: Value
    public let label: String
    public let count: Int?
    public let testId: String?
    public var id: Value { value }

    public init(_ value: Value, label: String, count: Int? = nil, testId: String? = nil) {
        self.value = value
        self.label = label
        self.count = count
        self.testId = testId
    }
}

/// Equal segments on the sunken track. Switching is a repeated action: the thumb moves with no
/// animation and a selection tick plays.
public struct KitSegmented<Value: Hashable>: View {
    let options: [KitSegmentOption<Value>]
    @Binding var selection: Value

    public init(_ options: [KitSegmentOption<Value>], selection: Binding<Value>) {
        self.options = options
        _selection = selection
    }

    /// Track padding: the thumb's radius plus this equals the track's radius (concentric corners).
    private static var inset: CGFloat { OSRadius.segment - OSRadius.segmentThumb }

    public var body: some View {
        HStack(spacing: 0) {
            ForEach(options) { option in
                let selected = option.value == selection
                Button {
                    guard option.value != selection else { return }
                    selection = option.value
                    KitHaptics.selectionChanged()
                } label: {
                    HStack(spacing: OSSpace.step1) {
                        Text(option.label).kitText(OSType.label)
                        if let count = option.count {
                            Text("\(count)")
                                .kitText(OSType.monoSmall, numeric: true)
                                .foregroundColor(selected ? OSColor.Text.secondary : OSColor.Text.muted)
                        }
                    }
                    .lineLimit(1)
                    .minimumScaleFactor(0.9)
                    .foregroundColor(selected ? OSColor.Text.primary : OSColor.Text.secondary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(
                        RoundedRectangle(cornerRadius: OSRadius.segmentThumb, style: .continuous)
                            .fill(selected ? OSColor.Surface.raised : Color.clear)
                            .kitElevation(selected ? OSElevation.card : [], radius: OSRadius.segmentThumb)
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selected ? .isSelected : [])
                .kitTestId(option.testId)
            }
        }
        .padding(KitSegmented.inset)
        .frame(height: OSLayout.touchTargetIos)
        .background(RoundedRectangle(cornerRadius: OSRadius.segment, style: .continuous).fill(OSColor.Surface.sunken))
    }
}
