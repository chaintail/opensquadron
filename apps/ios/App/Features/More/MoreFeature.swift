import SwiftUI

/// Stable home for the less frequent tasks without moving a core tab.
struct MoreFeature: Feature {
    var route: String { "more" }
    var title: String { "More" }
    var placement: Placement { .tab }
    var order: Int { 4 }
    var screenId: String { "more" }
    var glyph: KitGlyph? { .more }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        MoreScreen(nav: nav)
    }
}

struct MoreMenu {
    struct Item: Identifiable, Equatable {
        let id: String
        let title: String
        let detail: String
        let symbol: String
    }

    struct Group: Identifiable, Equatable {
        let id: String
        let items: [Item]
    }

    let groups: [Group]

    /// A screen is available only if the shell can actually open it. Proposal routes with
    /// parameters belong in the queue and must never be used as generic entry points.
    init(layout: ShellLayout, multisig: String?, name: String?, mode: IdentityMode) {
        let current = multisig.map { value in
            let key = KitTime.shortKey(value)
            guard let name, !name.isEmpty else { return key }
            return name + " · " + key
        }
        let wallet: String
        switch mode {
        case .none: wallet = "Connect a wallet or watch an address"
        case .watch(let address): wallet = "Watching " + KitTime.shortKey(address)
        case .wallet(_, let address): wallet = KitTime.shortKey(address)
        }
        var sections: [Group] = []
        func section(_ title: String, _ items: [Item]) {
            let available = items.filter { layout.resolve($0.id) != nil }
            if !available.isEmpty { sections.append(Group(id: title, items: available)) }
        }

        var squadron = [
            Item(id: "squadrons", title: current == nil ? "Open a squadron" : "Switch squadron",
                 detail: current ?? "Choose a saved squadron or add its address", symbol: "square.stack.3d.up")
        ]
        if case .wallet = mode {
            squadron.append(Item(id: "create", title: "Create a squadron", detail: "Set up members and approvals", symbol: "plus"))
        }
        section("Squadron", squadron)
        if current != nil {
            section("Treasury", [
                Item(id: "activity", title: "Activity", detail: "Transfers and completed actions", symbol: "clock"),
                Item(id: "members", title: "Members", detail: "Permissions and approval rules", symbol: "person.2"),
                Item(id: "limits", title: "Spending limits", detail: "Who can spend without a vote", symbol: "gauge.with.dots.needle.50percent"),
                Item(id: "positions", title: "Positions", detail: "Open positions by venue", symbol: "chart.bar"),
                Item(id: "risk", title: "Risk", detail: "Exposure and reserves", symbol: "shield.lefthalf.filled"),
                Item(id: "agents", title: "Agents", detail: "Review activity and proposed actions", symbol: "cpu")
            ])
            section("Payments", [
                Item(id: "send", title: "New transfer", detail: "Propose a payment", symbol: "arrow.up.right"),
                Item(id: "swap", title: "Swap", detail: "Propose a token exchange", symbol: "arrow.left.arrow.right")
            ])
        }
        section("Personal", [
            Item(id: "address-book", title: "Address book", detail: "Saved recipients", symbol: "person.crop.rectangle.stack"),
            Item(id: "connect", title: mode.key == nil ? "Connect" : "Wallet", detail: wallet, symbol: "wallet.pass"),
            Item(id: "notifications", title: "Notifications", detail: "Manage alerts", symbol: "bell"),
            Item(id: "settings", title: "Settings", detail: "Network, explorer and app lock", symbol: "gearshape")
        ])
        groups = sections
    }
}

private struct MoreScreen: View {
    @ObservedObject var nav: ShellNavigator
    @ObservedObject private var squadrons = SquadronsStore.shared
    @ObservedObject private var identity = IdentityStore.shared
    @ScaledMetric(relativeTo: .body) private var tile: CGFloat = 38

    private var menu: MoreMenu {
        let current = squadrons.currentMultisig
        return MoreMenu(layout: nav.layout, multisig: current, name: current.flatMap { squadrons.name(for: $0) },
                        mode: identity.mode)
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 22) {
                ForEach(menu.groups) { section in
                    VStack(alignment: .leading, spacing: 9) {
                        Text(section.id).font(.title3.weight(.semibold))
                            .accessibilityAddTraits(.isHeader)
                        VStack(spacing: 0) {
                            ForEach(section.items) { item in
                                if section.items.first?.id != item.id {
                                    Divider().padding(.leading, min(tile, 54) + 14)
                                }
                                row(item)
                            }
                        }
                        .padding(.horizontal, 16)
                        .background(TreasuryStyle.raised, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                    }
                }
            }
            .padding(.horizontal, 16).padding(.top, 10).padding(.bottom, 32)
        }
        .background(TreasuryStyle.paper)
    }

    private func row(_ item: MoreMenu.Item) -> some View {
        Button { nav.open(item.id) } label: {
            HStack(spacing: 14) {
                Image(systemName: item.symbol)
                    .font(.body.weight(.medium))
                    .frame(width: min(tile, 54), height: min(tile, 54))
                    .foregroundStyle(TreasuryStyle.accent)
                    .background(TreasuryStyle.wash, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(item.title).font(.headline)
                    Text(item.detail).font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                }
                .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold))
                    .foregroundStyle(TreasuryStyle.muted).accessibilityHidden(true)
            }
            .padding(.vertical, 13).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("more-\(item.id)")
    }
}
