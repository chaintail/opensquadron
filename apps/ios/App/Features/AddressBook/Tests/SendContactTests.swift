import ChainCore
import Foundation
@testable import OpenSquadron
import XCTest

@MainActor
final class SendContactTests: XCTestCase {
    private let squad = "AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4"
    private let recipient = "Dw3csjtS1PbDCrcpApnodqe36gdPsBSNNCo8ig9PdA2A"
    private let other = "4swvkSyeCo58WLqjtGFmofANYVMjnuAuTY4vfLgRRDPB"

    func testScopedAddressBookRoundTripRenameAndStaleDelete() throws {
        let suite = "send.contacts.tests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let book = SendAddressBook(defaults: defaults)
        let contact = SendContact(name: "Studio", address: recipient)
        try book.save(contact, in: squad)
        XCTAssertEqual(try book.contacts(in: other), [])
        XCTAssertEqual(try SendAddressBook(defaults: defaults).contacts(in: squad), [contact])
        XCTAssertThrowsError(try book.save(SendContact(name: "Another", address: recipient), in: squad))
        XCTAssertThrowsError(try book.save(SendContact(name: "STUDIO", address: other), in: squad))
        XCTAssertThrowsError(try book.save(SendContact(name: "Changed", address: other), in: squad, replacing: contact))
        let renamed = SendContact(name: "Studio reserve", address: recipient)
        try book.save(renamed, in: squad, replacing: contact)
        XCTAssertThrowsError(try book.remove(contact, in: squad))
        XCTAssertTrue(renamed.matches("reserve"))
        XCTAssertTrue(renamed.matches(String(recipient.prefix(6))))
        XCTAssertFalse(renamed.matches("unknown"))
        try book.remove(renamed, in: squad)
        XCTAssertTrue(try book.contacts(in: squad).isEmpty)
    }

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

    func testCorruptContactsArePreserved() throws {
        let suite = "send.contacts.tests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let book = SendAddressBook(defaults: defaults)
        let key = "opensquadron.contacts.v1." + squad
        let corrupt = Data([0xFF])
        defaults.set(corrupt, forKey: key)
        XCTAssertThrowsError(try book.contacts(in: squad))
        XCTAssertThrowsError(try book.save(SendContact(name: "New", address: recipient), in: squad))
        XCTAssertEqual(defaults.data(forKey: key), corrupt)
    }
}
