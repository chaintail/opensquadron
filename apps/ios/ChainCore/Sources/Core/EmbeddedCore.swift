import Foundation
import JavaScriptCore

/// Thread-safe JavaScriptCore runtime hosting the embedded OpenSquadron TypeScript core.
///
/// Route selection follows `proof/gates/js0.json` (`embedded-javascriptcore`).
/// No network transport, storage or key material exists inside this runtime: callers pass
/// verified account bytes and receive locally derived PDAs, decoded accounts or unsigned bytes.
public final class EmbeddedCore: @unchecked Sendable {
    private static let sharedLock = NSLock()
    private static var cachedShared: EmbeddedCore?

    private let queue = DispatchQueue(label: "opensquadron.chaincore.jsc")
    private let context: JSContext
    private var lastException: String?

    /// Returns a process-wide initialized runtime, creating it on first use.
    public static func shared() throws -> EmbeddedCore {
        sharedLock.lock()
        defer { sharedLock.unlock() }
        if let existing = cachedShared {
            return existing
        }
        let instance = try EmbeddedCore()
        cachedShared = instance
        return instance
    }

    public init() throws {
        guard let ctx = JSContext() else {
            throw ChainCoreError.runtimeUnavailable("Could not initialize JSContext")
        }
        self.context = ctx

        let bundleSource = try EmbeddedBundle.source()
        try queue.sync {
            ctx.exceptionHandler = { [weak self] _, error in
                self?.lastException = error?.toString() ?? "JavaScriptCore exception"
            }

            let control = ctx.evaluateScript(
                "(1n << 64n).toString() === '18446744073709551616' && new Uint8Array([255])[0] === 255"
            )
            if let error = self.lastException {
                throw ChainCoreError.runtimeUnavailable("Engine control exception: \(error)")
            }
            guard control?.toBool() == true else {
                throw ChainCoreError.runtimeUnavailable("JavaScriptCore BigInt or Uint8Array control failed")
            }

            let sourceURL = URL(string: "opensquadron://chaincore/core.js")
            ctx.evaluateScript(bundleSource, withSourceURL: sourceURL)
            if let error = self.lastException {
                throw ChainCoreError.runtimeUnavailable("Bundle load exception: \(error)")
            }

            guard let exported = ctx.objectForKeyedSubscript("ChainCoreJS"),
                  !exported.isUndefined, !exported.isNull
            else {
                throw ChainCoreError.runtimeUnavailable("ChainCoreJS global export missing after bundle load")
            }

            let probe = ctx.evaluateScript("ChainCoreJS.engineControl().ok")
            if let error = self.lastException {
                throw ChainCoreError.runtimeUnavailable("Bundle control exception: \(error)")
            }
            guard probe?.toBool() == true else {
                throw ChainCoreError.runtimeUnavailable("Bundle engineControl returned false")
            }
        }
    }

    /// Invokes a named export on `ChainCoreJS` with a JSON-encoded argument string and returns
    /// the JSON-encoded result string. Supports both synchronous functions and Promise-returning
    /// pure functions without exposing any network transport inside JavaScriptCore.
    public func invokeJSON(method: String, inputJSON: String, timeoutSeconds: TimeInterval = 15) throws -> String {
        guard Self.isValidMethodName(method) else {
            throw ChainCoreError.invalidMethod(method)
        }
        return try queue.sync {
            self.lastException = nil
            let undefined = JSValue(undefinedIn: context)
            context.setObject(inputJSON, forKeyedSubscript: "__osq_in" as NSString)
            context.setObject(undefined, forKeyedSubscript: "__osq_out" as NSString)
            context.setObject(undefined, forKeyedSubscript: "__osq_err" as NSString)
            defer {
                context.setObject(undefined, forKeyedSubscript: "__osq_in" as NSString)
                context.setObject(undefined, forKeyedSubscript: "__osq_out" as NSString)
                context.setObject(undefined, forKeyedSubscript: "__osq_err" as NSString)
            }

            let script = """
            (function() {
              try {
                var fn = ChainCoreJS["\(method)"];
                if (typeof fn !== "function") {
                  __osq_err = "Unknown ChainCoreJS method: \(method)";
                  return;
                }
                var out = fn(JSON.parse(__osq_in));
                if (out && typeof out.then === "function") {
                  out.then(
                    function(value) { __osq_out = JSON.stringify(value); },
                    function(err) { __osq_err = (err && err.message) ? String(err.message) : String(err); }
                  );
                } else {
                  __osq_out = JSON.stringify(out);
                }
              } catch (err) {
                __osq_err = (err && err.message) ? String(err.message) : String(err);
              }
            })();
            """

            context.evaluateScript(script)
            if isSettled() == false {
                // Drain microtasks triggered by resolved pure-JS promises.
                context.evaluateScript("void 0")
            }

            let deadline = Date().addingTimeInterval(timeoutSeconds)
            while !isSettled() && Date() < deadline {
                RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.001))
                context.evaluateScript("void 0")
            }

            if let error = self.lastException {
                throw ChainCoreError.javascriptException(error)
            }
            if let errVal = context.objectForKeyedSubscript("__osq_err"), !errVal.isUndefined, !errVal.isNull {
                throw ChainCoreError.javascriptException(errVal.toString() ?? "Unknown JavaScriptCore error")
            }
            guard let outVal = context.objectForKeyedSubscript("__osq_out"),
                  !outVal.isUndefined, !outVal.isNull,
                  let result = outVal.toString()
            else {
                throw ChainCoreError.javascriptTimeout(method)
            }
            return result
        }
    }

    public func invokeValue(method: String, input: JSONValue) throws -> JSONValue {
        let raw = try invokeJSON(method: method, inputJSON: StrictJSON.stringify(input, sortedKeys: false))
        return try StrictJSON.parse(raw)
    }

    public func invoke<Input: Encodable, Output: Decodable>(
        method: String,
        input: Input,
        as outputType: Output.Type
    ) throws -> Output {
        let encoder = JSONEncoder()
        let inputData = try encoder.encode(input)
        guard let inputText = String(data: inputData, encoding: .utf8) else {
            throw ChainCoreError.invalidEncoding("Could not encode UTF-8 input JSON")
        }
        let outputText = try invokeJSON(method: method, inputJSON: inputText)
        return try JSONDecoder().decode(outputType, from: Data(outputText.utf8))
    }

    private func isSettled() -> Bool {
        if lastException != nil { return true }
        if let outVal = context.objectForKeyedSubscript("__osq_out"), !outVal.isUndefined, !outVal.isNull {
            return true
        }
        if let errVal = context.objectForKeyedSubscript("__osq_err"), !errVal.isUndefined, !errVal.isNull {
            return true
        }
        return false
    }

    private static func isValidMethodName(_ name: String) -> Bool {
        guard !name.isEmpty, name.count <= 64 else { return false }
        let bytes = [UInt8](name.utf8)
        guard (bytes[0] >= UInt8(ascii: "a") && bytes[0] <= UInt8(ascii: "z"))
            || (bytes[0] >= UInt8(ascii: "A") && bytes[0] <= UInt8(ascii: "Z"))
        else { return false }
        return bytes.allSatisfy { b in
            (b >= UInt8(ascii: "a") && b <= UInt8(ascii: "z"))
                || (b >= UInt8(ascii: "A") && b <= UInt8(ascii: "Z"))
                || (b >= UInt8(ascii: "0") && b <= UInt8(ascii: "9"))
                || b == UInt8(ascii: "_")
        }
    }
}
