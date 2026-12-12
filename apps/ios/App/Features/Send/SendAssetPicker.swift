import ChainCore
import SwiftUI

struct SendAssetPicker: View {
    let multisig: String
    let overview: SquadronOverview?
    let onChoose: (SendSelection) -> Void

    @State private var vault: String
    @State private var asset: String
    @State private var customVault: String
    @State private var customMint: String
    @FocusState private var field: Input?
    @Environment(\.dismiss) private var dismiss

    private enum Input { case vault, mint }
    private static let other = "other"

    init(multisig: String, overview: SquadronOverview?, selection: SendSelection?, onChoose: @escaping (SendSelection) -> Void) {
        self.multisig = multisig
        self.overview = overview
        self.onChoose = onChoose
        let index = selection?.vaultIndex ?? 0
        let mint = selection?.mint ?? "SOL"
        let hasVault = overview?.snapshot.vaults.contains(where: { $0.index == Int64(index) }) ?? false
        let hasAsset = SendSelection.options(overview, vault: index).contains(mint)
        _vault = State(initialValue: index == 0 || hasVault ? String(index) : Self.other)
        _asset = State(initialValue: hasAsset ? mint : Self.other)
        _customVault = State(initialValue: index == 0 || hasVault ? "" : String(index))
        _customMint = State(initialValue: hasAsset ? "" : mint)
    }

    private var index: String { vault == Self.other ? customVault : vault }
    private var mint: String {
        asset == Self.other ? customMint.trimmingCharacters(in: .whitespacesAndNewlines) : asset
    }
    private var choice: SendSelection? { try? SendSelection.parse(vault: index, mint: mint) }

    private var indices: [UInt8] {
        let entries = overview?.snapshot.vaults.compactMap { UInt8(exactly: $0.index) } ?? []
        return Set(entries + [0]).sorted()
    }

    private var options: [String] {
        guard let number = UInt8(index) else { return ["SOL"] }
        return SendSelection.options(overview, vault: number)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Vault", selection: $vault) {
                        ForEach(indices, id: \.self) { number in
                            Text("Vault \(number)").tag(String(number))
                        }
                        Text("Other vault").tag(Self.other)
                    }
                    .onChange(of: index) { _ in
                        if !options.contains(asset), asset != Self.other {
                            customMint = asset
                            asset = Self.other
                        }
                    }
                    if vault == Self.other {
                        TextField("Vault index (0–255)", text: $customVault)
                            .focused($field, equals: .vault)
                            .keyboardType(.numberPad)
                            .frame(minHeight: TreasuryStyle.target)
                    }
                    if let number = UInt8(index), String(number) == index,
                       let address = try? SquadsPda.vault(multisig: multisig, index: number).address {
                        ReviewKey("Vault address", address)
                    }
                }
                Section {
                    Picker("Asset", selection: $asset) {
                        ForEach(options, id: \.self) { mint in Text(SendSelection.label(mint)).tag(mint) }
                        Text("Enter a mint").tag(Self.other)
                    }
                    .pickerStyle(.inline)
                    if asset == Self.other {
                        TextField("Token mint address", text: $customMint, axis: .vertical)
                            .font(.body.monospaced())
                            .focused($field, equals: .mint)
                            .autocorrectionDisabled()
                            .textInputAutocapitalization(.never)
                            .frame(minHeight: TreasuryStyle.target)
                    } else if mint != "SOL" {
                        ReviewKey("Mint", mint)
                    }
                } footer: {
                    Text("Both providers must agree on the vault balance, mint and decimal places.")
                }
            }
            .treasuryList()
            .navigationTitle("Vault and asset")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Use asset") {
                        if let choice { onChoose(choice); dismiss() }
                    }
                    .keyboardShortcut(.defaultAction)
                    .disabled(choice == nil || (asset == Self.other && mint == "SOL"))
                }
                ToolbarItemGroup(placement: .keyboard) {
                    Spacer()
                    Button("Done") { field = nil }
                }
            }
        }
    }
}
