import SwiftUI

struct ActivityConfigRows: View {
    let fee: UInt64?
    let units: UInt32?
    let dataLimit: UInt32?
    let heap: UInt32?

    var rows: [(title: String, value: String)] {
        [
            ("Priority fee", fee.map { String($0) + ($0 == 1 ? " lamport" : " lamports") } ?? "Not requested"),
            ("Compute unit limit", units.map { String($0) + " CU" } ?? "Not requested"),
            ("Loaded account data limit", dataLimit.map { String($0) + " bytes" } ?? "Not requested"),
            ("Heap size", heap.map { String($0) + " bytes" } ?? "Not requested")
        ]
    }

    var body: some View {
        VStack(alignment: .leading, spacing: TreasuryStyle.inset) {
            ForEach(rows, id: \.title) { item in
                ReviewKey(item.title, item.value)
            }
        }
        .padding(.vertical, TreasuryStyle.gap)
        .kitTestId("activity-config")
    }
}
