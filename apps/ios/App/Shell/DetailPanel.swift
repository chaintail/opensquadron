import SwiftUI

/// One detail panel on S10. Every `App/Panels/<id>/<Id>Panel.swift` declares one type named
/// `<Id>Panel` (`VenuePanel` for `venue`) conforming to this, with an `init()` that takes no
/// arguments, where `<id>` is a `DetailPanelId` of packages/contracts. Every panel takes the same
/// input type, the contracts' `DetailPanelInput` model.
public protocol DetailPanel {
    associatedtype Input
    associatedtype Content: View

    /// The `DetailPanelId`, equal to the folder name.
    var id: String { get }

    /// Draws the panel, or nothing when the input carries no data for it.
    @ViewBuilder func content(_ input: Input) -> Content
}

/// A panel with its input type fixed, so S10 can hold a list of them.
public struct AnyDetailPanel<Input>: Identifiable {
    public let id: String
    private let make: (Input) -> AnyView

    init(id: String, make: @escaping (Input) -> AnyView) {
        self.id = id
        self.make = make
    }

    public func content(_ input: Input) -> AnyView {
        make(input)
    }
}

public extension DetailPanel {
    /// This panel for inputs of type `I`, or nil when it takes another input type.
    func erased<I>(as _: I.Type) -> AnyDetailPanel<I>? {
        guard ObjectIdentifier(I.self) == ObjectIdentifier(Input.self) else { return nil }
        return AnyDetailPanel(id: id) { input in
            guard let typed = input as? Input else { return AnyView(EmptyView()) }
            return AnyView(self.content(typed))
        }
    }
}

public enum ShellPanels {
    /// The panels in this build, in `DetailPanelId` order, for inputs of type `I`.
    public static func panels<I>(for _: I.Type) -> [AnyDetailPanel<I>] {
        ShellRegistry.panels.compactMap { $0.erased(as: I.self) }
    }

    /// Every `DetailPanelId`, in order, from packages/contracts/schema/core/DetailPanelId.json.
    public static var order: [String] { ShellRegistry.panelOrder }
}
