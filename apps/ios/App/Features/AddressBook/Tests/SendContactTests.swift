import ChainCore
import Foundation
@testable import OpenSquadron
import XCTest

@MainActor
final class SendContactTests: XCTestCase {
    private let squad = "AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4"
    private let recipient = "Dw3csjtS1PbDCrcpApnodqe36gdPsBSNNCo8ig9PdA2A"
    private let other = "4swvkSyeCo58WLqjtGFmofANYVMjnuAuTY4vfLgRRDPB"

    func testAddressAndQRValidationNeverTruncatesAPaymentRequest() {
        XCTAssertEqual(SendContact.scannedAddress(" \(recipient)\n"), recipient)
        XCTAssertEqual(SendContact.scannedAddress("solana:\(recipient)"), recipient)
        XCTAssertNil(SendContact.scannedAddress("solana:\(recipient)?amount=2"))
        XCTAssertNil(SendContact.scannedAddress("https://example.net/\(recipient)"))
        XCTAssertNil(SendContact.scannedAddress(DecodePrograms.system))
        XCTAssertNil(SendContact.scannedAddress(DecodePrograms.token2022))
        XCTAssertFalse(SendContact.validName("A\u{202E}B"))
        XCTAssertFalse(SendContact.validName("A\nB"))
        XCTAssertFalse(SendContact.validName(String(repeating: "a", count: 49)))
    }

}
