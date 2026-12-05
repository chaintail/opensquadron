import SwiftUI

/// One segment: its value, its label and an optional count.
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

/// Stock segmented `Picker` with a selection haptic on change.
public struct KitSegmented<Value: Hashable>: View {
    let options: [KitSegmentOption<Value>]
    @Binding var selection: Value

    public init(_ options: [KitSegmentOption<Value>], selection: Binding<Value>) {
        self.options = options
        _selection = selection
    }

    public var body: some View {
        Picker("", selection: $selection) {
            ForEach(options) { option in
                Text(title(for: option))
                    .tag(option.value)
                    .kitTestId(option.testId)
            }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .frame(minHeight: 44)
        .onChange(of: selection) { _ in
            KitHaptics.selectionChanged()
        }
    }

    private func title(for option: KitSegmentOption<Value>) -> String {
        if let count = option.count {
            return "\(option.label) \(count)"
        }
        return option.label
    }
}
