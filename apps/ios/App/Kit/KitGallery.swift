#if DEBUG
import SwiftUI

/// Every kit part in a stock inset grouped `List`, for Xcode previews and simulator review.
/// Debug builds only; never a registered screen of the app.
struct KitGallery: View {
    /// A fixed clock for still frames: 4 Dec 2026 14:02 UTC.
    static let now: Int64 = 1_796_392_920_000

    var body: some View {
        NavigationStack {
            List {
                Section("Type") {
                    MoneyDisplay("4210000.53", rounding: .halfEven)
                    Text("Proposals").kitText(OSType.title)
                    Text("Hedge 1.2 SOL short on Jupiter").kitText(OSType.heading)
                    Text("Vault 0").kitText(OSType.placard).foregroundStyle(.secondary)
                    Text("2 of 3 members approve").kitText(OSType.body)
                    LabeledContent("Vault") {
                        KeyText("5Fq2nWbYQ8d3kXyJcT1mVhR7pLs9aZeUgHoNiBw4Wd8K")
                    }
                    KeyText("5Fq2nWbYQ8d3kXyJcT1mVhR7pLs9aZeUgHoNiBw4Wd8K", full: true)
                }

                Section("Buttons") {
                    VStack(alignment: .leading, spacing: 12) {
                        KitButton("Approve 12,500 USDC", tone: .primary, wide: true) {}
                        KitFlow(spacing: 12, rowSpacing: 8) {
                            KitButton("Reject", tone: .secondary) {}
                            KitButton("Copy link", small: true, glyph: .copy) {}
                            KitIconButton(.close, label: "Close") {}
                        }
                        KitButton("Execute", tone: .pass, wide: true) {}
                        KitButton("Cancel proposal", tone: .danger, wide: true) {}.disabled(true)
                    }
                    .padding(.vertical, 4)
                }

                Section("Hold") {
                    VStack(alignment: .leading, spacing: 12) {
                        HoldToConfirm(.approve, object: "proposal 3") {}
                        HoldFace(.approve, object: "proposal 3", phase: .holding, progress: 0.5)
                        HoldFace(.approve, object: "proposal 3", phase: .done, done: "Opening Phantom")
                        AckGate(.approve, object: "proposal 3") {}
                        NothingToSign(.endpoints)
                    }
                    .padding(.vertical, 4)
                }

                Section("Tags") {
                    VStack(alignment: .leading, spacing: 12) {
                        KitFlow {
                            ForEach(KitTagId.allCases, id: \.self) { KitTag($0) }
                            SettlementChip(.pending)
                            SettlementChip(.filled)
                            SourceChip(.pyth, observedAt: KitGallery.now - 4_000, now: KitGallery.now, freshMs: 60_000)
                            SourceChip(.pyth, observedAt: KitGallery.now - 120_000, now: KitGallery.now, freshMs: 60_000)
                            CountdownChip(executableAt: KitGallery.now + 42_000, now: KitGallery.now)
                            CountdownChip(executableAt: KitGallery.now, now: KitGallery.now)
                        }
                        HStack(spacing: 8) {
                            FilterChip("Needs you", pressed: true, count: 2) {}
                            FilterChip("History", pressed: false) {}
                        }
                    }
                    .padding(.vertical, 4)
                }

                Section("Proposals") {
                    FlightStrip(
                        state: .you, index: "#3", kind: "Hedge", vault: "Vault 0", age: "4 min",
                        title: "Open a 1.2 SOL short on Jupiter at 2x", amount: "$163.20",
                        checks: [StripCheck("Known program"), StripCheck("Price \u{2212}0.4%", tone: .review)]
                    ) {
                        Formation(FormationInput(voters: 3, threshold: 2, approved: 1, yourTurn: true))
                    }
                    FlightStrip(
                        state: .ready, index: "#2", kind: "Send", agent: "Planner", age: "1 h",
                        title: "Send 25 USDC to the rent collector", amount: "$25.00"
                    ) {
                        CountdownChip(executableAt: KitGallery.now + 42_000, now: KitGallery.now)
                    }
                    FlightStrip(
                        state: .executed, index: "#1", kind: "Settings change", age: "2 d",
                        title: "Change the threshold to 2 of 3"
                    ) {
                        ToneTag("Executed", tone: .pass)
                    }
                }

                Section("Data") {
                    AllocationBar([
                        KitShare(id: "sol", label: "SOL", value: "1820.4", share: "61.2%"),
                        KitShare(id: "usdc", label: "USDC", value: "910.1", share: "30.6%"),
                        KitShare(id: "jito", label: "JitoSOL", value: "243.9", share: "8.2%"),
                    ], label: "Vault 0 by asset")
                    .padding(.vertical, 4)
                    KitGauge(value: "61.2", tone: .ink, text: "61.2%", label: "Share 61.2%")
                    KitGauge(value: "40", before: "55", tone: .review, text: "40%", label: "Health 40%")
                    LabeledContent("Daily change") {
                        MoneyText("0.42", rounding: .halfEven, signed: true)
                    }
                    LabeledContent("Unrealised") {
                        MoneyText("-1.2", rounding: .halfEven, signed: true)
                    }
                    LabeledContent("Balance") {
                        LiveValue("$319.53", value: "319.53")
                    }
                }

                Section("Segments") {
                    GallerySegments()
                }

                Section("Sheet") {
                    SheetSurface(title: "Approve", meta: "#3", heading: "Open a 1.2 SOL short on Jupiter at 2x", onClose: {}) {
                        HoldFace(.approve, object: "proposal 3")
                    }
                    .listRowInsets(EdgeInsets())
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("Kit")
        }
    }
}

/// Full-height grouped layout of every kit part without scroll clipping, for full-page renders.
struct KitGalleryContent: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            KitGalleryUpper()
            KitGalleryLower()
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 20)
        .background(Color(.systemGroupedBackground))
    }
}

struct KitGalleryUpper: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            kitGallerySection("Type") {
                VStack(alignment: .leading, spacing: 10) {
                    MoneyDisplay("4210000.53", rounding: .halfEven)
                    Divider()
                    Text("Proposals").kitText(OSType.title)
                    Text("Hedge 1.2 SOL short on Jupiter").kitText(OSType.heading)
                    Text("Vault 0").kitText(OSType.placard).foregroundStyle(.secondary)
                    Text("2 of 3 members approve").kitText(OSType.body)
                    Divider()
                    LabeledContent("Vault") {
                        KeyText("5Fq2nWbYQ8d3kXyJcT1mVhR7pLs9aZeUgHoNiBw4Wd8K")
                    }
                    KeyText("5Fq2nWbYQ8d3kXyJcT1mVhR7pLs9aZeUgHoNiBw4Wd8K", full: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .kitCard()
            }

            kitGallerySection("Buttons") {
                VStack(alignment: .leading, spacing: 12) {
                    KitButton("Approve 12,500 USDC", tone: .primary, wide: true) {}
                    KitFlow(spacing: 12, rowSpacing: 8) {
                        KitButton("Reject", tone: .secondary) {}
                        KitButton("Copy link", small: true, glyph: .copy) {}
                        KitIconButton(.close, label: "Close") {}
                    }
                    KitButton("Execute", tone: .pass, wide: true) {}
                    KitButton("Cancel proposal", tone: .danger, wide: true) {}.disabled(true)
                }
                .kitCard()
            }

            kitGallerySection("Hold") {
                VStack(alignment: .leading, spacing: 12) {
                    HoldToConfirm(.approve, object: "proposal 3") {}
                    HoldFace(.approve, object: "proposal 3", phase: .holding, progress: 0.5)
                    HoldFace(.approve, object: "proposal 3", phase: .done, done: "Opening Phantom")
                    AckGate(.approve, object: "proposal 3") {}
                    NothingToSign(.endpoints)
                }
                .kitCard()
            }

            kitGallerySection("Tags") {
                VStack(alignment: .leading, spacing: 12) {
                    KitFlow {
                        ForEach(KitTagId.allCases, id: \.self) { KitTag($0) }
                        SettlementChip(.pending)
                        SettlementChip(.filled)
                        SourceChip(.pyth, observedAt: KitGallery.now - 4_000, now: KitGallery.now, freshMs: 60_000)
                        SourceChip(.pyth, observedAt: KitGallery.now - 120_000, now: KitGallery.now, freshMs: 60_000)
                        CountdownChip(executableAt: KitGallery.now + 42_000, now: KitGallery.now)
                        CountdownChip(executableAt: KitGallery.now, now: KitGallery.now)
                    }
                    HStack(spacing: 8) {
                        FilterChip("Needs you", pressed: true, count: 2) {}
                        FilterChip("History", pressed: false) {}
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .kitCard()
            }
        }
    }
}

struct KitGalleryLower: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            kitGallerySection("Proposals") {
                VStack(alignment: .leading, spacing: 12) {
                    FlightStrip(
                        state: .you, index: "#3", kind: "Hedge", vault: "Vault 0", age: "4 min",
                        title: "Open a 1.2 SOL short on Jupiter at 2x", amount: "$163.20",
                        checks: [StripCheck("Known program"), StripCheck("Price \u{2212}0.4%", tone: .review)]
                    ) {
                        Formation(FormationInput(voters: 3, threshold: 2, approved: 1, yourTurn: true))
                    }
                    Divider()
                    FlightStrip(
                        state: .ready, index: "#2", kind: "Send", agent: "Planner", age: "1 h",
                        title: "Send 25 USDC to the rent collector", amount: "$25.00"
                    ) {
                        CountdownChip(executableAt: KitGallery.now + 42_000, now: KitGallery.now)
                    }
                    Divider()
                    FlightStrip(
                        state: .executed, index: "#1", kind: "Settings change", age: "2 d",
                        title: "Change the threshold to 2 of 3"
                    ) {
                        ToneTag("Executed", tone: .pass)
                    }
                }
                .kitCard()
            }

            kitGallerySection("Data") {
                VStack(alignment: .leading, spacing: 12) {
                    AllocationBar([
                        KitShare(id: "sol", label: "SOL", value: "1820.4", share: "61.2%"),
                        KitShare(id: "usdc", label: "USDC", value: "910.1", share: "30.6%"),
                        KitShare(id: "jito", label: "JitoSOL", value: "243.9", share: "8.2%"),
                    ], label: "Vault 0 by asset")
                    Divider()
                    KitGauge(value: "61.2", tone: .ink, text: "61.2%", label: "Share 61.2%")
                    KitGauge(value: "40", before: "55", tone: .review, text: "40%", label: "Health 40%")
                    Divider()
                    LabeledContent("Daily change") {
                        MoneyText("0.42", rounding: .halfEven, signed: true)
                    }
                    LabeledContent("Unrealised") {
                        MoneyText("-1.2", rounding: .halfEven, signed: true)
                    }
                    LabeledContent("Balance") {
                        LiveValue("$319.53", value: "319.53")
                    }
                }
                .kitCard()
            }

            kitGallerySection("Segments") {
                GallerySegments()
                    .kitCard()
            }

            kitGallerySection("Sheet") {
                SheetSurface(title: "Approve", meta: "#3", heading: "Open a 1.2 SOL short on Jupiter at 2x", onClose: {}) {
                    HoldFace(.approve, object: "proposal 3")
                }
                .background(
                    Color(.secondarySystemGroupedBackground),
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
            }
        }
    }
}

private func kitGallerySection<Content: View>(_ title: String, @ViewBuilder _ content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 8) {
        SectionHead(title)
            .padding(.horizontal, 4)
        content()
    }
}

private struct GallerySegments: View {
    @State private var tab = "needs"

    var body: some View {
        KitSegmented([
            KitSegmentOption("needs", label: "Needs you", count: 2),
            KitSegmentOption("active", label: "Active", count: 5),
            KitSegmentOption("history", label: "History"),
        ], selection: $tab)
    }
}

struct KitGallery_Previews: PreviewProvider {
    static var previews: some View {
        Group {
            KitGallery().previewDisplayName("Light")
            KitGallery().preferredColorScheme(.dark).previewDisplayName("Dark")
        }
    }
}
#endif
