// Stands in for the person and for apps in the tests: reads and writes a named pasteboard.
import AppKit
let a = CommandLine.arguments, board = NSPasteboard(name: .init(a[1]))
switch a[2] {
case "read": print(board.string(forType: .string) ?? "(none)")
case "types": print((board.types ?? []).map(\.rawValue).joined(separator: " "))
case "write": board.clearContents(); board.setString(a[3], forType: .string)
case "rich": board.clearContents(); let i = NSPasteboardItem(); i.setString(a[3], forType: .string); i.setData(Data("<b>\(a[3])</b>".utf8), forType: .html); i.setData(Data([1, 2, 3, 0, 255]), forType: .init("test.binary")); board.writeObjects([i])
case "hex": print(board.data(forType: .init("test.binary")).map { $0.map { String($0) }.joined(separator: ",") } ?? "(none)")
case "clear": board.releaseGlobally()
default: exit(64)
}
