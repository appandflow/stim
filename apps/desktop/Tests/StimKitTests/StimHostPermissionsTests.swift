import Foundation
import StimKit
import Testing

struct StimHostPermissionsTests {
  @Test func classifiesServerPermissionOwnerFromHealthHostAndOwnership() {
    let releaseApp = URL(fileURLWithPath: "/Users/me/Applications/Stim Host.app")
    let devApp = URL(fileURLWithPath: "/Applications/Stim Host Dev.app")
    let lookup: (String) -> URL? = { name in
      switch name {
      case "Stim Host": return releaseApp
      case "Stim Host Dev": return devApp
      default: return nil
      }
    }

    let releaseHost = ServerHealth.HostApp(name: "Stim Host", screenRecording: false, accessibility: false)
    let devHost = ServerHealth.HostApp(name: "Stim Host Dev", screenRecording: true, accessibility: false)
    let missingHost = ServerHealth.HostApp(name: "Other Host", screenRecording: false, accessibility: false)

    #expect(
      ServerPermissionOwner.classify(serverOwned: false, host: releaseHost, appURL: lookup)
        == .stimHost(name: "Stim Host", appURL: releaseApp))
    #expect(
      ServerPermissionOwner.classify(serverOwned: true, host: devHost, appURL: lookup)
        == .stimHost(name: "Stim Host Dev", appURL: devApp))
    #expect(
      ServerPermissionOwner.classify(serverOwned: false, host: missingHost, appURL: lookup)
        == .stimHost(name: "Other Host", appURL: nil))
    #expect(ServerPermissionOwner.classify(serverOwned: true, host: nil, appURL: lookup) == .desktop)
    #expect(ServerPermissionOwner.classify(serverOwned: false, host: nil, appURL: lookup) == .external)
  }

  @Test func buildsOpenLaunchRequestSoStimHostHasLaunchdParent() {
    let appURL = URL(fileURLWithPath: "/Users/me/Applications/Stim Host.app")
    let request = StimHostPermissions.requestPermissionsRequest(appURL: appURL)
    #expect(request.executable == "/usr/bin/open")
    #expect(request.arguments == ["-n", "-a", appURL.path, "--args", "request-permissions"])
  }

  @Test func locatesOnlyAllowlistedExecutableStimHostBundles() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("stim-host-tests-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let userApps = root.appendingPathComponent("user-apps")
    let systemApps = root.appendingPathComponent("system-apps")
    let userRelease = userApps.appendingPathComponent("Stim Host.app")
    let systemRelease = systemApps.appendingPathComponent("Stim Host.app")
    let userDev = userApps.appendingPathComponent("Stim Host Dev.app")
    let arbitraryApp = userApps.appendingPathComponent("Other Host.app")

    func writeHost(at appURL: URL, executable: Bool = true) throws {
      let binary = StimHostPermissions.executableURL(for: appURL)
      try FileManager.default.createDirectory(at: binary.deletingLastPathComponent(), withIntermediateDirectories: true)
      try Data("#!/bin/sh\nexit 0\n".utf8).write(to: binary)
      try FileManager.default.setAttributes([.posixPermissions: executable ? 0o755 : 0o644], ofItemAtPath: binary.path)
    }

    try writeHost(at: systemRelease)
    try writeHost(at: userDev, executable: false)
    try writeHost(at: arbitraryApp)

    #expect(
      StimHostPermissions.installedAppURL(named: "Stim Host", searchDirectories: [userApps, systemApps])
        == systemRelease)
    #expect(
      StimHostPermissions.installedAppURL(named: "Stim Host Dev", searchDirectories: [userApps, systemApps]) == nil)

    try writeHost(at: userRelease)
    try writeHost(at: userDev, executable: true)
    #expect(
      StimHostPermissions.installedAppURL(named: "Stim Host", searchDirectories: [userApps, systemApps])
        == userRelease)
    #expect(
      StimHostPermissions.installedAppURL(named: "Stim Host Dev", searchDirectories: [userApps, systemApps]) == userDev)

    #expect(
      StimHostPermissions.installedAppURL(named: "Other Host", searchDirectories: [userApps, systemApps]) == nil)
    #expect(
      StimHostPermissions.installedAppURL(named: "../Stim Host", searchDirectories: [userApps, systemApps]) == nil)
    #expect(StimHostPermissions.installedAppURL(named: "", searchDirectories: [userApps, systemApps]) == nil)
  }
}
