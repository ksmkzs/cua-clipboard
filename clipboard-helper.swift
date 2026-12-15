// clipboard-helper: the parts of an agent clipboard that need macOS itself. One JSON request per
// line on stdin, one reply per line on stdout. Started by cua-filter.mjs, one per proxy.
//
//   insert     put text at the insertion point of an app through Accessibility; no clipboard is used
//   set, get   the text of a session's own clipboard (kept in this process only)
//   take/taken around a copy key: what the app copies goes to the session's clipboard, and the
//              person's clipboard is put back
//   put/back   around a paste key: the session's content is on the system clipboard until the app
//              has read it, then the person's clipboard is put back
//   lock/unlock around a paste the runtime does by itself
// The person's clipboard is never put back over something that was copied in the meantime.
import AppKit
import ApplicationServices

struct Failure: Error { let code: String, message: String }
func pump(_ seconds: TimeInterval) { CFRunLoopRunInMode(.defaultMode, seconds, true) }
func until(_ timeout: TimeInterval, _ test: () -> Bool) -> Bool {
    let end = ProcessInfo.processInfo.systemUptime + timeout
    while !test() { if ProcessInfo.processInfo.systemUptime >= end { return false }; pump(0.02) }
    return true
}
let environment = ProcessInfo.processInfo.environment

// MARK: Accessibility

func attr(_ e: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(e, name as CFString, &value) == .success ? value : nil
}
func element(_ e: AXUIElement, _ name: String) -> AXUIElement? {
    guard let value = attr(e, name), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}
func settable(_ e: AXUIElement, _ name: String) -> Bool {
    var yes: DarwinBoolean = false
    return AXUIElementIsAttributeSettable(e, name as CFString, &yes) == .success && yes.boolValue
}
func runningApp(_ name: String) -> NSRunningApplication? {
    let wanted = name.trimmingCharacters(in: .whitespaces).lowercased()
    let path = wanted.hasSuffix("/") ? String(wanted.dropLast()) : wanted
    let found = NSWorkspace.shared.runningApplications.filter { app in
        if app.bundleIdentifier?.lowercased() == wanted { return true }
        guard app.activationPolicy != .prohibited, let url = app.bundleURL else { return false }
        return url.path.lowercased() == path || app.localizedName?.lowercased() == wanted
            || url.deletingPathExtension().lastPathComponent.lowercased() == wanted
    }
    return found.count == 1 ? found[0] : nil
}
/// What changes when text arrives: the caret or selection, and the length (or the value itself).
func trace(_ e: AXUIElement) -> String {
    var range = CFRange(location: -1, length: -1)
    if let value = attr(e, kAXSelectedTextRangeAttribute), CFGetTypeID(value) == AXValueGetTypeID() { AXValueGetValue(value as! AXValue, .cfRange, &range) }
    let size = (attr(e, kAXNumberOfCharactersAttribute) as? Int).map(String.init) ?? (attr(e, kAXValueAttribute) as? String ?? "")
    return "\(range.location),\(range.length),\(size)"
}
func insert(_ request: [String: Any]) throws -> [String: Any] {
    func no(_ why: String) -> [String: Any] { ["done": false, "why": why] }
    let text = request["text"] as? String ?? ""
    guard AXIsProcessTrusted() else { return no("permission") }
    guard let app = runningApp(request["app"] as? String ?? ""), let bundle = app.bundleIdentifier?.lowercased() else { return no("app") }
    guard (request["allowed"] as? [String] ?? []).contains(bundle) else { return no("not-allowed") }
    let root = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(root, 3)
    guard let focus = element(root, kAXFocusedUIElementAttribute) else { return no("focus") }
    AXUIElementSetMessagingTimeout(focus, 3)
    if attr(focus, kAXSubroleAttribute) as? String == kAXSecureTextFieldSubrole { return no("secure") }
    if bundle == "com.apple.safari" {
        // Only the window that belongs to the session.
        guard let uuid = request["window"] as? String, let window = element(focus, kAXWindowAttribute),
              (attr(window, kAXIdentifierAttribute) as? String ?? "").uppercased().contains("UUID=" + uuid.uppercased()) else { return no("window") }
    }
    guard settable(focus, kAXSelectedTextAttribute) else { return no("not-editable") }
    var web: AXUIElement?, node: AXUIElement? = focus, depth = 0
    while let here = node, depth < 80 {
        if attr(here, kAXRoleAttribute) as? String == "AXWebArea" { web = here; break }
        node = element(here, kAXParentAttribute); depth += 1
    }
    let before = trace(focus)
    if let web {
        // WebKit accepts AXSelectedText and ignores it; its text operation is a real edit (the page gets
        // beforeinput and input events).
        guard let marker = attr(focus, "AXSelectedTextMarkerRange") else { return no("web") }
        var result: CFTypeRef?
        let status = AXUIElementCopyParameterizedAttributeValue(web, "AXTextOperation" as CFString, [
            "AXTextOperationMarkerRanges": [marker], "AXTextOperationType": "TextOperationReplace",
            "AXTextOperationReplacementString": text, "AXTextOperationSmartReplace": false] as CFDictionary, &result)
        if status == .cannotComplete { return ["done": false, "uncertain": true] }
        guard status == .success, (result as? [Any])?.isEmpty == false else { return no("web") }
        return until(1.5, { trace(focus) != before }) ? ["done": true, "how": "web"] : ["done": false, "uncertain": true]
    }
    let status = AXUIElementSetAttributeValue(focus, kAXSelectedTextAttribute as CFString, text as CFString)
    if status == .cannotComplete { return ["done": false, "uncertain": true] }
    guard status == .success else { return no("refused") }
    return until(0.8, { trace(focus) != before }) ? ["done": true, "how": "native"] : no("ignored")
}

// MARK: Clipboards

typealias Content = [[NSPasteboard.PasteboardType: Data]]
let board = environment["CUA_CLIPBOARD_BOARD"].map { NSPasteboard(name: .init($0)) } ?? NSPasteboard.general
let transient = NSPasteboard.PasteboardType("org.nspasteboard.TransientType"), concealed = NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")
var sessions: [String: Content] = [:]

func read() -> Content {
    (board.pasteboardItems ?? []).map { item in
        Dictionary(item.types.compactMap { type in item.data(forType: type).map { (type, $0) } }, uniquingKeysWith: { a, _ in a })
    }.filter { !$0.isEmpty }
}
func plain(_ content: Content) -> String? {
    let parts = content.compactMap { $0[.string].flatMap { String(data: $0, encoding: .utf8) } }
    return parts.isEmpty ? nil : parts.joined(separator: "\n")
}
/// Text and nothing else, so that inserting it loses nothing.
func textOnly(_ content: Content) -> Bool {
    content.count == 1 && content[0].keys.allSatisfy { $0 == .string || $0.rawValue == "NSStringPboardType" || $0.rawValue.hasPrefix("public.utf") || $0 == transient || $0 == concealed }
}
/// Hands out the content when somebody asks for it, which tells when the app has read it.
final class Provider: NSObject, NSPasteboardItemDataProvider {
    let data: [NSPasteboard.PasteboardType: Data]
    static var firstRead: TimeInterval?
    init(_ data: [NSPasteboard.PasteboardType: Data]) { self.data = data }
    func pasteboard(_ pasteboard: NSPasteboard?, item: NSPasteboardItem, provideDataForType type: NSPasteboard.PasteboardType) {
        if let value = data[type] { item.setData(value, forType: type) }
        if Provider.firstRead == nil { Provider.firstRead = ProcessInfo.processInfo.systemUptime }
    }
}
/// The person's clipboard while it is borrowed, and the lock that keeps other sessions out meanwhile.
struct Loan { let descriptor: Int32; var saved: Content?; var count: Int; var since: TimeInterval; var providers: [Provider] = [] }
var loan: Loan?

func borrow(save: Bool) throws {
    if loan != nil { giveBack() }
    let dir = environment["CUA_CLIPBOARD_STATE_DIR"] ?? NSHomeDirectory() + "/Library/Application Support/cua-clipboard"
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let descriptor = open(dir + "/lock", O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
    guard descriptor >= 0 else { throw Failure(code: "LOCK", message: "the clipboard lock could not be opened") }
    let wait = Double(environment["CUA_CLIPBOARD_WAIT_S"] ?? "") ?? 10
    guard until(wait, { flock(descriptor, LOCK_EX | LOCK_NB) == 0 }) else {
        close(descriptor); throw Failure(code: "BUSY", message: "another agent session is using the system clipboard")
    }
    if save, #available(macOS 15.4, *), board.accessBehavior == .ask || board.accessBehavior == .alwaysDeny {
        // Reading would put a question on the person's screen.
        close(descriptor); throw Failure(code: "NO_ACCESS", message: "macOS does not let this program read the clipboard")
    }
    loan = Loan(descriptor: descriptor, saved: save ? read() : nil, count: board.changeCount, since: ProcessInfo.processInfo.systemUptime)
}
/// Returns whether the clipboard was still as this program left it (and the person's content is back).
@discardableResult func giveBack() -> Bool {
    guard let now = loan else { return false }
    defer { close(now.descriptor); loan = nil }
    guard let saved = now.saved, board.changeCount == now.count else { return false }
    board.clearContents()
    let items = saved.map { data -> NSPasteboardItem in
        let item = NSPasteboardItem(); for (type, value) in data { item.setData(value, forType: type) }; return item
    }
    if !items.isEmpty { board.writeObjects(items) }
    return true
}

func handle(_ request: [String: Any]) throws -> [String: Any] {
    let session = request["session"] as? String ?? ""
    switch request["op"] as? String {
    case "insert": return try insert(request)
    case "set":
        sessions[session] = [[.string: Data((request["text"] as? String ?? "").utf8)]]
        return [:]
    case "get":
        guard let content = sessions[session] else { return ["empty": true] }
        return ["empty": false, "text": plain(content) ?? NSNull(), "textOnly": textOnly(content), "types": content.first.map { $0.keys.map(\.rawValue).sorted() } ?? []]
    case "forget": sessions[session] = nil; return [:]
    case "take": try borrow(save: true); return [:]
    case "taken":
        guard let start = loan else { throw Failure(code: "STATE", message: "no copy was started") }
        let copied = until(request["wait"] as? Double ?? 1.2) { board.changeCount != start.count }
        guard copied else { close(start.descriptor); loan = nil; return ["copied": false] }
        // Apps clear first and write afterwards: wait until it is quiet.
        var last = -1
        _ = until(1) { let same = board.changeCount == last && !(board.types ?? []).isEmpty; last = board.changeCount; if !same { pump(0.05) }; return same }
        loan!.count = board.changeCount
        let content = read()
        sessions[session] = content
        let restored = giveBack()
        return ["copied": !content.isEmpty, "restored": restored, "characters": plain(content)?.count ?? NSNull(), "types": content.first.map { $0.keys.map(\.rawValue).sorted() } ?? []]
    case "put":
        let content: Content = (request["text"] as? String).map { [[.string: Data($0.utf8)]] } ?? sessions[session] ?? []
        guard !content.isEmpty else { throw Failure(code: "EMPTY", message: "this session's clipboard is empty") }
        try borrow(save: true)
        Provider.firstRead = nil
        board.prepareForNewContents(with: .currentHostOnly)
        let providers = content.map(Provider.init)
        board.writeObjects(providers.map { provider in
            let item = NSPasteboardItem()
            item.setDataProvider(provider, forTypes: Array(provider.data.keys))
            item.setData(Data(), forType: transient); item.setData(Data(), forType: concealed)   // clipboard managers leave it out
            return item
        })
        loan!.providers = providers; loan!.count = board.changeCount; loan!.since = ProcessInfo.processInfo.systemUptime
        return [:]
    case "back":
        guard let start = loan else { throw Failure(code: "STATE", message: "no paste was started") }
        let now = { ProcessInfo.processInfo.systemUptime }, asked = now()
        _ = until(request["wait"] as? Double ?? 3) { Provider.firstRead != nil || board.changeCount != start.count }
        let wasRead = Provider.firstRead != nil
        // Something else may have been the first reader, and an app may read several formats.
        if wasRead { _ = until(2) { now() - max(Provider.firstRead!, asked) > 0.5 } }
        return ["read": wasRead, "restored": giveBack()]
    case "lock": try borrow(save: false); return [:]
    case "unlock": giveBack(); return [:]
    case "release": let had = loan != nil; giveBack(); return ["had": had]
    default: throw Failure(code: "REQUEST", message: "unknown request")
    }
}

func reply(_ value: [String: Any]) {
    let data = (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])) ?? Data("{\"ok\":false}".utf8)
    FileHandle.standardOutput.write(data + Data("\n".utf8))
}
if CommandLine.arguments.dropFirst().first == "--version" { print("1.0.0"); exit(0) }
signal(SIGPIPE, SIG_IGN)
var queue: [String] = [], ended = false
Thread.detachNewThread {
    while let line = readLine() {
        // Through the run loop, not the main queue: macOS asks for promised data while a request waits.
        CFRunLoopPerformBlock(CFRunLoopGetMain(), CFRunLoopMode.defaultMode.rawValue) { queue.append(line); CFRunLoopStop(CFRunLoopGetMain()) }
        CFRunLoopWakeUp(CFRunLoopGetMain())
    }
    CFRunLoopPerformBlock(CFRunLoopGetMain(), CFRunLoopMode.defaultMode.rawValue) { ended = true; CFRunLoopStop(CFRunLoopGetMain()) }
    CFRunLoopWakeUp(CFRunLoopGetMain())
}
while true {
    if !queue.isEmpty {
        let line = queue.removeFirst()
        let request = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] ?? [:]
        do { reply(["ok": true, "result": try handle(request)]) }
        catch let error as Failure { reply(["ok": false, "code": error.code, "message": error.message]) }
        catch { reply(["ok": false, "code": "ERROR", "message": "\(error)"]) }
    } else if ended { giveBack(); exit(0) } else { pump(1) }
}
