import ChainCore
import SwiftUI

/// The website request is distinct from the outer message the member signs.
struct WebsiteRequestDetails: View {
    let request: WebsiteRequest

    var body: some View {
        DisclosureGroup {
            VStack(alignment: .leading, spacing: TreasuryStyle.inset) {
                let packet = request.transaction
                Text(packet.version == nil ? "Legacy transaction" : "Version 0 transaction").font(.subheadline.weight(.semibold))
                ReviewKey("Site packet SHA-256", packet.fingerprint)
                ReviewKey("Site blockhash", packet.blockhash)
                if let units = request.unitLimit { ReviewKey("Compute unit limit", String(units)) }
                if let price = request.unitPrice { ReviewKey("Micro-lamports per compute unit", String(price)) }
                ForEach(packet.message.addressTableLookups, id: \.accountKey) { lookup in
                    ReviewKey("Lookup table", lookup.accountKey)
                    Text("\(lookup.writableIndexes.count) writable · \(lookup.readonlyIndexes.count) read only")
                        .font(.footnote).foregroundStyle(TreasuryStyle.muted)
                }
                ForEach(Array(request.accounts.enumerated()), id: \.offset) { i, key in
                    let role = key.isSigner ? "Vault signer" : key.isWritable ? "Writable" : "Read only"
                    ReviewKey("\(i + 1) · \(role)", key.pubkey)
                }
            }
            .padding(.vertical, TreasuryStyle.gap)
        } label: {
            Label("Site transaction · \(request.accounts.count) accounts", systemImage: "doc.text.magnifyingglass")
                .frame(minHeight: TreasuryStyle.target)
                .fixedSize(horizontal: false, vertical: true)
        }
        .kitTestId("apps-request-accounts")
    }
}
