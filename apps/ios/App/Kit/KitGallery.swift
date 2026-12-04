#if DEBUG
import SwiftUI

/// Every kit part on one page, for Xcode previews and for the kit renders (`KitRenderTests`).
/// Debug builds only; never a screen of the app.
struct KitGallery: View {
    /// A fixed clock for still frames: 4 Dec 2026 14:02 UTC.
    static let now: Int64 = 1_796_392_920_000

    var body: some View {
        ScrollView {
            KitGalleryContent()
                .kitImmediateTouches()
        }
        .background(OSColor.Surface.base.ignoresSafeArea())
    }
}

/// The gallery's parts without the scroll view, so `ImageRenderer` can draw them.
struct KitGalleryContent: View {
    var body: some View {
        VStack(alignment: .leading, spacing: OSLayout.sectionGapPhone) {
            section("Type") {
                VStack(alignment: .leading, spacing: OSSpace.step2) {
                    MoneyDisplay("4210000.53", rounding: .halfEven)
                    Text("Proposals").kitText(OSType.title)
                    Text("Hedge 1.2 SOL short on Jupiter").kitText(OSType.heading)
                    Text("Vault 0").kitText(OSType.placard).foregroundColor(OSColor.Text.secondary)
                    Text("2 of 3 members approve").kitText(OSType.body)
                    KeyText("5Fq2nWbYQ8d3kXyJcT1mVhR7pLs9aZeUgHoNiBw4Wd8K")
                    KeyText("5Fq2nWbYQ8d3kXyJcT1mVhR7pLs9aZeUgHoNiBw4Wd8K", full: true)
                }
            }
            section("Buttons") {
                VStack(alignment: .leading, spacing: OSSpace.step3) {
                    KitButton("Approve 12,500 USDC", tone: .primary, wide: true) {}
                    HStack(spacing: OSSpace.step3) {
                        KitButton("Reject", tone: .secondary) {}
                        KitButton("Copy link", small: true, glyph: .copy) {}
                        KitIconButton(.close, label: "Close") {}
                    }
                    KitButton("Execute", tone: .pass, wide: true) {}
                    KitButton("Cancel proposal", tone: .danger, wide: true) {}.disabled(true)
                }
            }
            section("Hold") {
                VStack(alignment: .leading, spacing: OSSpace.step3) {
                    HoldToConfirm(.approve, object: "proposal 3") {}
                    HoldFace(.approve, object: "proposal 3", phase: .holding, progress: 0.5)
                    HoldFace(.approve, object: "proposal 3", phase: .done, done: "Opening Phantom")
                    AckGate(.approve, object: "proposal 3") {}
                    NothingToSign(.endpoints)
                }
            }
            section("Tags") {
                KitFlow {
                    ForEach(KitTagId.allCases, id: \.self) { KitTag($0) }
                    SettlementChip(.pending)
                    SettlementChip(.filled)
                    SourceChip(.pyth, observedAt: KitGallery.now - 4_000, now: KitGallery.now, freshMs: 60_000)
                    SourceChip(.pyth, observedAt: KitGallery.now - 120_000, now: KitGallery.now, freshMs: 60_000)
                    CountdownChip(executableAt: KitGallery.now + 42_000, now: KitGallery.now)
                    CountdownChip(executableAt: KitGallery.now, now: KitGallery.now)
                    FilterChip("Needs you", pressed: true, count: 2) {}
                    FilterChip("History", pressed: false) {}
                }
            }
            section("Strips") {
                VStack(spacing: OSSpace.step2) {
                    FlightStrip(state: .you, index: "#3", kind: "Hedge", vault: "Vault 0", age: "4 min",
                                title: "Open a 1.2 SOL short on Jupiter at 2x", amount: "$163.20",
                                checks: [StripCheck("Known program"), StripCheck("Price \u{2212}0.4%", tone: .review)]) {
                        Formation(FormationInput(voters: 3, threshold: 2, approved: 1, yourTurn: true))
                    }
                    FlightStrip(state: .ready, index: "#2", kind: "Send", agent: "Planner", age: "1 h",
                                title: "Send 25 USDC to the rent collector", amount: "$25.00") {
                        CountdownChip(executableAt: KitGallery.now + 42_000, now: KitGallery.now)
                    }
                    FlightStrip(state: .executed, index: "#1", kind: "Settings change", age: "2 d",
                                title: "Change the threshold to 2 of 3") {
                        ToneTag("Executed", tone: .pass)
                    }
                }
            }
            section("Data") {
                VStack(alignment: .leading, spacing: OSSpace.step4) {
                    AllocationBar([
                        KitShare(id: "sol", label: "SOL", value: "1820.4", share: "61.2%"),
                        KitShare(id: "usdc", label: "USDC", value: "910.1", share: "30.6%"),
                        KitShare(id: "jito", label: "JitoSOL", value: "243.9", share: "8.2%"),
                    ], label: "Vault 0 by asset")
                    KitGauge(value: "61.2", tone: .ink, text: "61.2%", label: "Share 61.2%")
                    KitGauge(value: "40", before: "55", tone: .review, text: "40%", label: "Health 40%")
                    HStack(spacing: OSSpace.step4) {
                        MoneyText("0.42", rounding: .halfEven, signed: true)
                        MoneyText("-1.2", rounding: .halfEven, signed: true)
                        LiveValue("$319.53", value: "319.53")
                    }
                }
            }
            section("Segments") {
                GallerySegments()
            }
            section("Sheet") {
                SheetSurface(title: "Approve", meta: "#3", heading: "Open a 1.2 SOL short on Jupiter at 2x", onClose: {}) {
                    HoldFace(.approve, object: "proposal 3")
                }
                .background(OSColor.Surface.raised)
                .clipShape(RoundedRectangle(cornerRadius: OSRadius.lg, style: .continuous))
            }
        }
        .padding(.horizontal, OSLayout.gutterPhone)
        .padding(.vertical, OSSpace.step5)
        .background(OSColor.Surface.base)
    }

    private func section<Content: View>(_ title: String, @ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: OSLayout.sectionHeadGap) {
            SectionHead(title)
            content()
        }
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
            KitGallery().previewDisplayName("393")
            KitGallery().environment(\.kitNarrow, true).previewDisplayName("375")
        }
    }
}
#endif
