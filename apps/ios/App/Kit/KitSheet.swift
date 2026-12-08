import SwiftUI

/// Sheet content header and body using stock typography, spacing and a 44 pt close button.
public struct SheetSurface<Content: View>: View {
    let title: String?
    let meta: String?
    let heading: String?
    let onClose: (() -> Void)?
    let content: Content

    public init(title: String? = nil, meta: String? = nil, heading: String? = nil, onClose: (() -> Void)? = nil, @ViewBuilder content: () -> Content) {
        self.title = title
        self.meta = meta
        self.heading = heading
        self.onClose = onClose
        self.content = content()
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if title != nil || meta != nil || onClose != nil {
                HStack(spacing: 8) {
                    if let title {
                        Text(title)
                            .font(.headline)
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                    }
                    if let meta {
                        Text(meta)
                            .font(.subheadline.monospacedDigit())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    if let onClose {
                        KitIconButton(.close, label: "Close", action: onClose)
                    }
                }
                .frame(minHeight: 44)
            }
            if let heading {
                Text(KitNumber.keepUnits(heading))
                    .font(.title2.weight(.semibold).monospacedDigit())
                    .foregroundStyle(.primary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 4)
            }
            content
                .padding(.top, 12)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// System sheet detents and dismiss behaviour: medium and large, large only at accessibility type
/// sizes, using iOS's default corner radius and material.
struct KitSheetChrome: ViewModifier {
    let dismissible: Bool
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var holding = false

    func body(content: Content) -> some View {
        let detents: Set<PresentationDetent> = typeSize.isAccessibilitySize ? [.large] : [.medium, .large]
        content
            .presentationDetents(detents)
            .presentationDragIndicator(.visible)
            .interactiveDismissDisabled(!dismissible || holding)
            .onPreferenceChange(KitHoldActiveKey.self) { holding = $0 }
    }
}

public extension View {
    /// Presents a stock system sheet with detents and hold-safe dismiss handling.
    func kitSheet<Sheet: View>(isPresented: Binding<Bool>, dismissible: Bool = true, @ViewBuilder content: @escaping () -> Sheet) -> some View {
        sheet(isPresented: isPresented) {
            content().modifier(KitSheetChrome(dismissible: dismissible))
        }
    }

    /// Presents a stock system sheet for an identifiable item.
    func kitSheet<Item: Identifiable, Sheet: View>(item: Binding<Item?>, dismissible: Bool = true, @ViewBuilder content: @escaping (Item) -> Sheet) -> some View {
        sheet(item: item) { value in
            content(value).modifier(KitSheetChrome(dismissible: dismissible))
        }
    }
}
