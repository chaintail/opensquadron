@testable import OpenSquadron
import XCTest

/// The cases of packages/ui-web test/format.test.ts that the iOS kit shares.
final class KitFormatTests: XCTestCase {
    private let minus = "\u{2212}"
    private let nbsp = "\u{00A0}"

    func testUsdRoundsAsNamed() throws {
        XCTAssertEqual(try KitNumber.usd("319.534", .halfEven), "$319.53")
        XCTAssertEqual(try KitNumber.usd("319.535", .halfEven), "$319.54")
        XCTAssertEqual(try KitNumber.usd("319.545", .halfEven), "$319.54")
        XCTAssertEqual(try KitNumber.usd("319.5451", .halfEven), "$319.55")
        XCTAssertEqual(try KitNumber.usd("-1.2", .halfEven), "\(minus)$1.20")
        XCTAssertEqual(try KitNumber.usd("0.42", .halfEven, sign: .always), "+$0.42")
        XCTAssertEqual(try KitNumber.usd("1234567.891", .towardZero), "$1,234,567.89")
        XCTAssertEqual(try KitNumber.usd("1234567.891", .awayFromZero), "$1,234,567.90")
        XCTAssertEqual(try KitNumber.usd("-0.001", .floor), "\(minus)$0.01")
        XCTAssertEqual(try KitNumber.usd("-0.001", .ceil), "$0.00")
        XCTAssertEqual(try KitNumber.usd("9.999", .awayFromZero), "$10.00")
        XCTAssertEqual(try KitNumber.usd("0", .halfEven, sign: .always), "$0.00")
    }

    func testUsdKeepsDigitsPastSixtyFourBits() throws {
        XCTAssertEqual(try KitNumber.usd("123456789012345678901234.5", .halfEven), "$123,456,789,012,345,678,901,234.50")
    }

    func testRejectsInexactInput() {
        XCTAssertThrowsError(try KitNumber.usd("1e3", .halfEven))
        XCTAssertThrowsError(try KitNumber.usd("01.5", .halfEven))
        XCTAssertThrowsError(try KitNumber.usd("1.", .halfEven))
        XCTAssertThrowsError(try KitNumber.usd("", .halfEven))
    }

    func testTokenAmounts() throws {
        XCTAssertEqual(try KitNumber.tokenAmount("1.99764", symbol: "SOL", decimals: 9, .towardZero), "1.9976\(nbsp)SOL")
        XCTAssertEqual(try KitNumber.tokenAmount("59.8412", symbol: "USDC", decimals: 6, .halfEven), "59.84\(nbsp)USDC")
        XCTAssertEqual(try KitNumber.tokenAmount("12.123456789", symbol: "JitoSOL", decimals: 9, .towardZero), "12.123456\(nbsp)JitoSOL")
        XCTAssertEqual(try KitNumber.rawToExact("1997640000", decimals: 9), "1.99764")
        XCTAssertEqual(try KitNumber.rawToExact("5", decimals: 6), "0.000005")
        XCTAssertEqual(try KitNumber.rawToExact("18446744073709551615", decimals: 0), "18446744073709551615")
        XCTAssertEqual(try KitNumber.tokenFromRaw("59841200", decimals: 6, symbol: "USDC", .halfEven), "59.84\(nbsp)USDC")
        XCTAssertThrowsError(try KitNumber.rawToExact("-1", decimals: 6))
    }

    func testCompareAndSum() throws {
        XCTAssertEqual(try KitNumber.compare("1.10", "1.1"), 0)
        XCTAssertEqual(try KitNumber.compare("-0", "0"), 0)
        XCTAssertEqual(try KitNumber.compare("-2", "-10"), 1)
        XCTAssertEqual(try KitNumber.compare("99999999999999999999.1", "99999999999999999999.09"), 1)
        XCTAssertEqual(try KitNumber.sum(["1.5", "2.25", "-0.75"]), "3")
        XCTAssertEqual(try KitNumber.sum(["-1.5", "0.25"]), "-1.25")
        XCTAssertEqual(try KitNumber.sum([]), "0")
    }

}
