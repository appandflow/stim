import Foundation
import StimKit
import Testing

struct StimHostPermissionsTests {
  @Test func parsesValidPermissionJSONAndRejectsInvalidPayloads() {
    #expect(
      StimHostPermissions.parsePermissions(Data(#"{"screenRecording":true,"accessibility":true}"#.utf8))
        == .init(screenRecording: true, accessibility: true))
    #expect(
      StimHostPermissions.parsePermissions(Data(#"{"screenRecording":false,"accessibility":true}"#.utf8))
        == .init(screenRecording: false, accessibility: true))
    #expect(
      StimHostPermissions.parsePermissions(Data(#"{"screenRecording":true,"accessibility":false}"#.utf8))
        == .init(screenRecording: true, accessibility: false))
    #expect(
      StimHostPermissions.parsePermissions(Data(#"{"screenRecording":false,"accessibility":false}"#.utf8))
        == .init(screenRecording: false, accessibility: false))
    #expect(StimHostPermissions.parsePermissions(Data(#"{"screenRecording":true}"#.utf8)) == nil)
    #expect(StimHostPermissions.parsePermissions(Data(#"{"screenRecording":"yes","accessibility":false}"#.utf8)) == nil)
    #expect(StimHostPermissions.parsePermissions(Data("not json".utf8)) == nil)
    #expect(StimHostPermissions.parsePermissions(Data()) == nil)
  }

  @Test func classifiesServerPermissionOwner() {
    let releaseExec = "/Users/me/Applications/Stim Host.app/Contents/MacOS/stim-host"
    let devExec = "/Applications/Stim Host Dev.app/Contents/MacOS/stim-host"

    #expect(ServerPermissionOwner.classify(serverOwned: true, parentExecutablePath: nil) == .desktop)
    #expect(ServerPermissionOwner.classify(serverOwned: true, parentExecutablePath: releaseExec) == .desktop)

    #expect(
      ServerPermissionOwner.classify(serverOwned: false, parentExecutablePath: releaseExec)
        == .stimHost(appURL: URL(fileURLWithPath: "/Users/me/Applications/Stim Host.app")))
    #expect(
      ServerPermissionOwner.classify(serverOwned: false, parentExecutablePath: devExec)
        == .stimHost(appURL: URL(fileURLWithPath: "/Applications/Stim Host Dev.app")))

    #expect(ServerPermissionOwner.classify(serverOwned: false, parentExecutablePath: nil) == .external)
    #expect(ServerPermissionOwner.classify(serverOwned: false, parentExecutablePath: "") == .external)
    #expect(ServerPermissionOwner.classify(serverOwned: false, parentExecutablePath: "/usr/local/bin/node") == .external)
    #expect(
      ServerPermissionOwner.classify(
        serverOwned: false, parentExecutablePath: "/Applications/Other.app/Contents/MacOS/stim-host") == .external)
    #expect(
      ServerPermissionOwner.classify(
        serverOwned: false, parentExecutablePath: "/Applications/Stim Host.app/Contents/MacOS/other") == .external)
  }

  @Test func buildsOpenLaunchRequestSoStimHostHasLaunchdParent() {
    let appURL = URL(fileURLWithPath: "/Users/me/Applications/Stim Host.app")
    let request = StimHostPermissions.requestPermissionsRequest(appURL: appURL)
    #expect(request.executable == "/usr/bin/open")
    #expect(request.arguments == ["-n", "-a", appURL.path, "--args", "request-permissions"])
  }

  @Test func locatesInstalledAppAndProbesExecutable() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("stim-host-tests-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let userApps = root.appendingPathComponent("user-apps")
    let systemApps = root.appendingPathComponent("system-apps")
    let devApp = userApps.appendingPathComponent("Stim Host Dev.app")
    let releaseApp = systemApps.appendingPathComponent("Stim Host.app")

    func writeHost(at appURL: URL, script: String, executable: Bool = true) throws {
      let binary = StimHostPermissions.executableURL(for: appURL)
      try FileManager.default.createDirectory(at: binary.deletingLastPathComponent(), withIntermediateDirectories: true)
      try Data(script.utf8).write(to: binary)
      try FileManager.default.setAttributes([.posixPermissions: executable ? 0o755 : 0o644], ofItemAtPath: binary.path)
    }

    try writeHost(at: releaseApp, script: "#!/bin/sh\nprintf '{\"screenRecording\":false,\"accessibility\":true}\\n'\n")
    #expect(StimHostPermissions.installedAppURL(searchDirectories: [userApps, systemApps]) == releaseApp)

    try writeHost(
      at: devApp, script: "#!/bin/sh\nprintf '{\"screenRecording\":true,\"accessibility\":false}\\n'\n", executable: false)
    #expect(StimHostPermissions.installedAppURL(searchDirectories: [userApps, systemApps]) == releaseApp)

    try writeHost(
      at: devApp, script: "#!/bin/sh\nprintf '{\"screenRecording\":true,\"accessibility\":false}\\n'\n", executable: true)
    #expect(StimHostPermissions.installedAppURL(searchDirectories: [userApps, systemApps]) == devApp)

    let status = await StimHostPermissions.probe(appURL: devApp)
    #expect(status == .init(screenRecording: true, accessibility: false))
    #expect(StimHostPermissions.displayName(for: devApp) == "Stim Host Dev")
    #expect(StimHostPermissions.displayName(for: releaseApp) == "Stim Host")
  }
}
