import Foundation
import JavaScriptCore
import CryptoKit

func sha(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
let args = CommandLine.arguments
guard args.count == 4 else { fatalError("Usage: Runner core.js inputs.json result.json") }
let bundle = try Data(contentsOf: URL(fileURLWithPath: args[1]))
let inputs = try Data(contentsOf: URL(fileURLWithPath: args[2]))
guard let source = String(data: bundle, encoding: .utf8), let input = String(data: inputs, encoding: .utf8), let context = JSContext() else { fatalError("Invalid UTF-8 or unavailable JavaScriptCore") }
var exception: String? = nil
context.exceptionHandler = { _, error in exception = error?.toString() ?? "JavaScriptCore exception" }
let start = DispatchTime.now().uptimeNanoseconds
// Engine control is separate from the bundle. There are no native codec callbacks.
guard context.evaluateScript("(1n << 64n).toString() === '18446744073709551616' && new Uint8Array([255])[0] === 255")?.toBool() == true else { fatalError("JavaScriptCore control failed") }
let loadStart = DispatchTime.now().uptimeNanoseconds
context.evaluateScript(source, withSourceURL: URL(fileURLWithPath: args[1]))
let loadMs = Double(DispatchTime.now().uptimeNanoseconds - loadStart) / 1_000_000
if let error = exception { fatalError("Bundle load: \(error)") }
context.setObject(input, forKeyedSubscript: "__input" as NSString)
let runStart = DispatchTime.now().uptimeNanoseconds
context.evaluateScript("var __output, __failure; JS0.run(JSON.parse(__input)).then(r => { __output = JSON.stringify(r); }, e => { __failure = String(e); });")
let deadline = Date().addingTimeInterval(30)
while context.objectForKeyedSubscript("__output").isUndefined && context.objectForKeyedSubscript("__failure").isUndefined && exception == nil && Date() < deadline {
    RunLoop.current.run(until: Date().addingTimeInterval(0.001))
    context.evaluateScript("void 0")
}
if let error = exception { fatalError("Bundle run: \(error)") }
if !context.objectForKeyedSubscript("__failure").isUndefined { fatalError(context.objectForKeyedSubscript("__failure").toString()) }
guard let output = context.objectForKeyedSubscript("__output").toString(), let data = output.data(using: .utf8), var result = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { fatalError("No result before deadline") }
result["runtime"] = ["engine": "JavaScriptCore", "platform": "macOS", "osVersion": ProcessInfo.processInfo.operatingSystemVersionString, "engineControl": "pass", "nativeCodecCallbacks": 0, "loadMs": loadMs, "vectorRunMs": Double(DispatchTime.now().uptimeNanoseconds-runStart)/1_000_000, "totalMs": Double(DispatchTime.now().uptimeNanoseconds-start)/1_000_000]
result["bundle"] = ["bytes":bundle.count,"sha256":sha(bundle)]
result["inputsSha256"] = sha(inputs)
result["runnerSha256"] = sha(try Data(contentsOf: URL(fileURLWithPath: args[0])))
try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys]).write(to: URL(fileURLWithPath: args[3]), options: .atomic)
print("\(result["status"] ?? "fail") JavaScriptCore files=\((result["files"] as? [Any])?.count ?? 0) bytes=\(bundle.count) sha=\(sha(bundle)) receipt=\(args[3])")
exit(result["status"] as? String == "pass" ? 0 : 1)
