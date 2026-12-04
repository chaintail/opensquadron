import SwiftUI

/// The sheet panel's content as drawn: a head with the placard by verb ("Approve"), the proposal
/// index in mono and a close button, one heading line, then the body. The sheet itself is the
/// system's (`kitSheet`), so its detents, drag and grabber are the platform's own.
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
                HStack(spacing: OSSpace.step2) {
                    if let title {
                        Text(title)
                            .kitText(OSType.placard)
                            .foregroundColor(OSColor.Text.primary)
                            .lineLimit(1)
                    }
                    if let meta {
                        Text(meta)
                            .kitText(OSType.mono, numeric: true)
                            .foregroundColor(OSColor.Text.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    if let onClose {
                        KitIconButton(.close, label: "Close", action: onClose)
                    }
                }
                .frame(minHeight: OSLayout.touchTargetIos)
            }
            if let heading {
                Text(KitNumber.keepUnits(heading))
                    .kitText(OSType.detailTitle, numeric: true)
                    .foregroundColor(OSColor.Text.primary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, OSSpace.step1)
            }
            content
                .padding(.top, OSSpace.step3)
        }
        .padding(.horizontal, OSLayout.gutterPhone)
        .padding(.top, OSSpace.step4)
        .padding(.bottom, OSSpace.step4)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Detents, corner radius and surface of every kit sheet: medium and large, large only at
/// accessibility type sizes; `radius.lg` top corners on the raised surface.
struct KitSheetChrome: ViewModifier {
    let dismissible: Bool
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var holding = false

    func body(content: Content) -> some View {
        let detents: Set<PresentationDetent> = typeSize.isAccessibilitySize ? [.large] : [.medium, .large]
        let base = content
            .presentationDetents(detents)
            .presentationDragIndicator(.visible)
            .interactiveDismissDisabled(!dismissible || holding)
            .onPreferenceChange(KitHoldActiveKey.self) { holding = $0 }
        if #available(iOS 16.4, *) {
            base
                .presentationCornerRadius(OSRadius.lg)
                .presentationBackground(OSColor.Surface.raised)
        } else {
            base.background(OSColor.Surface.raised.ignoresSafeArea())
        }
    }
}

public extension View {
    /// Presents a system sheet with the kit's detents and surface. `dismissible: false` while a
    /// wallet or a send is in flight: the drag and the swipe do nothing.
    func kitSheet<Sheet: View>(isPresented: Binding<Bool>, dismissible: Bool = true, @ViewBuilder content: @escaping () -> Sheet) -> some View {
        sheet(isPresented: isPresented) {
            content().modifier(KitSheetChrome(dismissible: dismissible))
        }
    }

    /// The same, presenting for an item.
    func kitSheet<Item: Identifiable, Sheet: View>(item: Binding<Item?>, dismissible: Bool = true, @ViewBuilder content: @escaping (Item) -> Sheet) -> some View {
        sheet(item: item) { value in
            content(value).modifier(KitSheetChrome(dismissible: dismissible))
        }
    }
}
