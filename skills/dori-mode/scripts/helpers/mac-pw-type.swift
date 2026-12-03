// mac-pw-type: types the password read on stdin into the Mac password sheet (SecurityAgent), and only when that
// sheet's focused field is a secure (password) field. The keys are posted to the SecurityAgent process itself, so
// nothing reaches another app even if one comes to the front. Exit 0 typed (then Return), 2 not a password field or
// no sheet (nothing typed), 3 cannot type. `--check` only reports. `--cancel` sends Escape to the sheet (허용 안 함).
// `--app NAME` targets a password sheet attached to that app's window (Safari '서명 안 된 확장 허용', 지브 2026-12-03):
// then the focused secure field must sit inside an AXSheet, and the keys go to that app's process only.
import ApplicationServices
import AppKit

func attr(_ e: AXUIElement, _ name: String) -> CFTypeRef? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}
guard AXIsProcessTrusted() else { FileHandle.standardError.write("no-accessibility\n".data(using: .utf8)!); exit(3) }
let args = CommandLine.arguments
let target = args.firstIndex(of: "--app").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil }
let wanted = target ?? "SecurityAgent"
guard let sa = NSWorkspace.shared.runningApplications.first(where: { $0.executableURL?.lastPathComponent == wanted || $0.localizedName == wanted }) else {
  FileHandle.standardError.write("no-sheet\n".data(using: .utf8)!); exit(2)
}
let pid = sa.processIdentifier
let app = AXUIElementCreateApplication(pid)
func send(_ code: CGKeyCode, _ s: String?) {
  for down in [true, false] {
    guard let ev = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { exit(3) }
    if let s = s { let u = Array(s.utf16); ev.keyboardSetUnicodeString(stringLength: u.count, unicodeString: u) }
    ev.postToPid(pid)
    usleep(8000)
  }
}
func inSheet(_ e: AXUIElement) -> Bool {
  var cur: AXUIElement? = e
  for _ in 0..<12 {
    guard let c = cur else { return false }
    if (attr(c, kAXRoleAttribute as String) as? String) == (kAXSheetRole as String) { return true }
    cur = attr(c, kAXParentAttribute as String).map { $0 as! AXUIElement }
  }
  return false
}
let focused = attr(app, kAXFocusedUIElementAttribute as String).map { $0 as! AXUIElement }
if args.contains("--cancel") {
  // Escape goes to the app only while its focus is inside the sheet, so it never closes anything else.
  if target != nil, !(focused.map(inSheet) ?? false) { FileHandle.standardError.write("not-in-sheet\n".data(using: .utf8)!); exit(2) }
  send(53, nil); print("cancelled"); exit(0)
}
guard let f = focused else { FileHandle.standardError.write("no-focus\n".data(using: .utf8)!); exit(2) }
if target != nil, !inSheet(f) { FileHandle.standardError.write("not-in-sheet\n".data(using: .utf8)!); exit(2) }
let sub = attr(f, kAXSubroleAttribute as String) as? String ?? ""
guard sub == (kAXSecureTextFieldSubrole as String) else { FileHandle.standardError.write("not-password-field \(sub)\n".data(using: .utf8)!); exit(2) }
if args.contains("--check") { print("ok \(pid)"); exit(0) }
let pw = String(data: FileHandle.standardInput.readDataToEndOfFile(), encoding: .utf8) ?? ""
if target != nil {
  // An app's own sheet ignores keys posted from outside (Safari typed nothing and took Return as a wrong password,
  // 2026-12-03), so the value is set through Accessibility on that one secure field.
  guard AXUIElementSetAttributeValue(f, kAXValueAttribute as CFString, pw as CFString) == .success,
        ((attr(f, kAXValueAttribute as String) as? String)?.count ?? -1) == pw.count else {
    FileHandle.standardError.write("set-failed\n".data(using: .utf8)!); exit(3)
  }
  // The sheet's OK ignores AXPress and keys posted to the process; a real Return does it. It goes out only while this
  // app is in front and its focus is still this secure field in the sheet, so it reaches nothing else.
  sa.activate()
  usleep(300000)
  let now = attr(app, kAXFocusedUIElementAttribute as String).map { $0 as! AXUIElement }
  guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid, let n = now, CFEqual(n, f), inSheet(n) else {
    FileHandle.standardError.write("focus-moved\n".data(using: .utf8)!); exit(3)
  }
  for down in [true, false] { CGEvent(keyboardEventSource: nil, virtualKey: 36, keyDown: down)?.post(tap: .cghidEventTap); usleep(8000) }
  print("typed")
  exit(0)
}
for ch in pw { send(0, String(ch)) }
usleep(150000)
send(36, nil)
print("typed")
