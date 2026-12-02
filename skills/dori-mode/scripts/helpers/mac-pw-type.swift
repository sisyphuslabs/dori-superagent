// mac-pw-type: types the password read on stdin into the Mac password sheet (SecurityAgent), and only when that
// sheet's focused field is a secure (password) field. The keys are posted to the SecurityAgent process itself, so
// nothing reaches another app even if one comes to the front. Exit 0 typed (then Return), 2 not a password field or
// no sheet (nothing typed), 3 cannot type. `--check` only reports. `--cancel` sends Escape to the sheet (허용 안 함).
import ApplicationServices
import AppKit

func attr(_ e: AXUIElement, _ name: String) -> CFTypeRef? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}
guard AXIsProcessTrusted() else { FileHandle.standardError.write("no-accessibility\n".data(using: .utf8)!); exit(3) }
guard let sa = NSWorkspace.shared.runningApplications.first(where: { $0.executableURL?.lastPathComponent == "SecurityAgent" }) else {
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
if CommandLine.arguments.contains("--cancel") { send(53, nil); print("cancelled"); exit(0) }
guard let f = attr(app, kAXFocusedUIElementAttribute as String) else { FileHandle.standardError.write("no-focus\n".data(using: .utf8)!); exit(2) }
let sub = attr(f as! AXUIElement, kAXSubroleAttribute as String) as? String ?? ""
guard sub == (kAXSecureTextFieldSubrole as String) else { FileHandle.standardError.write("not-password-field \(sub)\n".data(using: .utf8)!); exit(2) }
if CommandLine.arguments.contains("--check") { print("ok \(pid)"); exit(0) }
let pw = String(data: FileHandle.standardInput.readDataToEndOfFile(), encoding: .utf8) ?? ""
for ch in pw { send(0, String(ch)) }
usleep(150000)
send(36, nil)
print("typed")
