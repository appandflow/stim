import Foundation
import StimKit
import XCTest

@testable import StimDesktop

@MainActor final class NativeViewerPermissionsTests: XCTestCase {
  private var suiteName: String!
  private var defaults: UserDefaults!

  override func setUp() {
    super.setUp()
    suiteName = "NativeViewerPermissionsTests.\(UUID().uuidString)"
    defaults = UserDefaults(suiteName: suiteName)!
  }

  override func tearDown() {
    defaults.removePersistentDomain(forName: suiteName)
    defaults = nil
    suiteName = nil
    super.tearDown()
  }

  private func makeHealth(host: ServerHealth.HostApp? = nil, nativeViewerOpened: Bool = true) throws -> ServerHealth {
    var health = try JSONDecoder().decode(
      ServerHealth.self,
      from: Data(
        #"{"server":"stim-server","name":"Mac","version":"1","stim":"1","protocol":2,"stimHome":"/Users/me/.stim","tailscale":{"state":"running"}}"#
          .utf8))
    health.host = host
    health.nativeViewerOpened = nativeViewerOpened
    return health
  }

  func testAlreadyOfferedDesktopSetupDoesNotSuppressStimHostRemotePrompt() throws {
    let hostURL = URL(fileURLWithPath: "/Users/me/Applications/Stim Host.app")
    defaults.set(true, forKey: NativeViewerPermissions.offeredKey)
    let permissions = NativeViewerPermissions(
      dependencies: .init(
        defaults: defaults,
        desktopPermissions: { .init(screenRecording: true, accessibility: true) },
        requestDesktopScreenRecording: {},
        requestDesktopControl: {},
        installedAppURL: { $0 == "Stim Host" ? hostURL : nil },
        probeServerHealth: { _ in
          XCTFail("remoteViewerOpened should use health.host directly without probing")
          return nil
        },
        requestStimHostPermissions: { _ in },
        openSystemSettings: { _ in }))

    let health = try makeHealth(host: .init(name: "Stim Host", screenRecording: false, accessibility: false))
    permissions.remoteViewerOpened(health: health, owned: false, netPort: 7787)

    XCTAssertTrue(permissions.showsSetup)
    XCTAssertEqual(permissions.target, .stimHost(name: "Stim Host", appURL: hostURL))
    XCTAssertEqual(permissions.serverOwner, .stimHost(name: "Stim Host", appURL: hostURL))
    XCTAssertFalse(permissions.screenRecording)
    XCTAssertFalse(permissions.accessibility)
    XCTAssertEqual(permissions.revision, 0)
    XCTAssertEqual(permissions.liveHostPermissions, .init(screenRecording: false, accessibility: false))
    XCTAssertEqual(permissions.liveNetPort, 7787)
    XCTAssertTrue(defaults.bool(forKey: NativeViewerPermissions.stimHostOfferedKey))

    permissions.showsSetup = false
    permissions.remoteViewerOpened(health: health, owned: false, netPort: 7787)
    XCTAssertFalse(permissions.showsSetup)
  }

  func testRemoteViewerOpenedDoesNotPromptWhenStimHostAlreadyHasScreenRecording() throws {
    let hostURL = URL(fileURLWithPath: "/Users/me/Applications/Stim Host.app")
    let permissions = NativeViewerPermissions(
      dependencies: .init(
        defaults: defaults,
        desktopPermissions: { .init(screenRecording: true, accessibility: true) },
        requestDesktopScreenRecording: {},
        requestDesktopControl: {},
        installedAppURL: { $0 == "Stim Host" ? hostURL : nil },
        probeServerHealth: { _ in nil },
        requestStimHostPermissions: { _ in },
        openSystemSettings: { _ in }))

    let health = try makeHealth(host: .init(name: "Stim Host", screenRecording: true, accessibility: false))
    permissions.remoteViewerOpened(health: health, owned: false, netPort: 7787)

    XCTAssertFalse(permissions.showsSetup)
    XCTAssertEqual(permissions.serverOwner, .stimHost(name: "Stim Host", appURL: hostURL))
    XCTAssertEqual(permissions.liveHostPermissions, .init(screenRecording: true, accessibility: false))
    XCTAssertFalse(defaults.bool(forKey: NativeViewerPermissions.stimHostOfferedKey))
  }

  func testRemoteViewerOpenedTargetsDesktopWithExternalOwnerWhenUnwrapped() throws {
    let permissions = NativeViewerPermissions(
      dependencies: .init(
        defaults: defaults,
        desktopPermissions: { .init(screenRecording: false, accessibility: false) },
        requestDesktopScreenRecording: {},
        requestDesktopControl: {},
        installedAppURL: { _ in nil },
        probeServerHealth: { _ in
          XCTFail("Should not probe Stim Host for an external server")
          return nil
        },
        requestStimHostPermissions: { _ in },
        openSystemSettings: { _ in }))

    let health = try makeHealth(host: nil)
    permissions.remoteViewerOpened(health: health, owned: false, netPort: 7787)

    XCTAssertTrue(permissions.showsSetup)
    XCTAssertEqual(permissions.target, .desktop)
    XCTAssertEqual(permissions.serverOwner, .external)
    XCTAssertTrue(defaults.bool(forKey: NativeViewerPermissions.offeredKey))
    XCTAssertFalse(defaults.bool(forKey: NativeViewerPermissions.stimHostOfferedKey))
  }

  func testTargetSwitchingRoutesStimHostRequestsAndLeavesRevisionForDesktopOnly() async throws {
    let hostURL = URL(fileURLWithPath: "/Applications/Stim Host Dev.app")
    var probedHost = ServerHealth.HostApp(name: "Stim Host Dev", screenRecording: false, accessibility: false)
    var desktopScreenRequests = 0
    var desktopControlRequests = 0
    var stimHostRequests: [URL] = []
    var openedSettings: [String] = []

    let permissions = NativeViewerPermissions(
      dependencies: .init(
        defaults: defaults,
        desktopPermissions: { .init(screenRecording: true, accessibility: true) },
        requestDesktopScreenRecording: { desktopScreenRequests += 1 },
        requestDesktopControl: { desktopControlRequests += 1 },
        installedAppURL: { $0 == "Stim Host Dev" ? hostURL : nil },
        probeServerHealth: { port in
          XCTAssertEqual(port, 7787)
          return await MainActor.run { probedHost }
        },
        requestStimHostPermissions: { url in
          await MainActor.run { stimHostRequests.append(url) }
        },
        openSystemSettings: { openedSettings.append($0) }))

    let hostHealth = try makeHealth(host: probedHost, nativeViewerOpened: false)
    permissions.updateServerHealth(hostHealth, owned: false, netPort: 7787)
    XCTAssertEqual(permissions.revision, 0)

    permissions.openSetup()
    XCTAssertEqual(permissions.target, .desktop)
    XCTAssertTrue(permissions.screenRecording)
    XCTAssertTrue(permissions.accessibility)
    XCTAssertEqual(permissions.revision, 1)

    permissions.openStimHostSetup(
      name: "Stim Host Dev", appURL: hostURL, permissions: .init(screenRecording: false, accessibility: false))
    XCTAssertEqual(permissions.target, .stimHost(name: "Stim Host Dev", appURL: hostURL))
    XCTAssertFalse(permissions.screenRecording)
    XCTAssertFalse(permissions.accessibility)
    XCTAssertEqual(permissions.revision, 1)

    await permissions.requestScreenRecording()?.value
    await permissions.requestControl()?.value
    XCTAssertEqual(desktopScreenRequests, 0)
    XCTAssertEqual(desktopControlRequests, 0)
    XCTAssertEqual(stimHostRequests, [hostURL, hostURL])
    XCTAssertEqual(permissions.revision, 1)

    probedHost = .init(name: "Stim Host Dev", screenRecording: true, accessibility: true)
    await permissions.poll()?.value
    XCTAssertTrue(permissions.screenRecording)
    XCTAssertTrue(permissions.accessibility)
    XCTAssertEqual(permissions.liveHostPermissions, .init(screenRecording: true, accessibility: true))
    XCTAssertEqual(permissions.revision, 1)

    permissions.openStimHostSetup(
      name: "Stim Host Dev", appURL: nil, permissions: .init(screenRecording: false, accessibility: false))
    XCTAssertEqual(permissions.target, .stimHost(name: "Stim Host Dev", appURL: nil))
    await permissions.requestScreenRecording()?.value
    await permissions.requestControl()?.value
    XCTAssertEqual(openedSettings, ["Privacy_ScreenCapture", "Privacy_Accessibility"])

    permissions.openSetup()
    XCTAssertEqual(permissions.target, .desktop)
    XCTAssertTrue(permissions.screenRecording)
    XCTAssertEqual(permissions.revision, 2)
    await permissions.requestScreenRecording()?.value
    XCTAssertEqual(desktopScreenRequests, 1)
  }

  func testInFlightStimHostPollIsDiscardedWhenServerOwnerChanges() async throws {
    let hostURL = URL(fileURLWithPath: "/Users/me/Applications/Stim Host.app")
    var probeStarted: CheckedContinuation<Void, Never>?
    var resumeProbe: CheckedContinuation<ServerHealth.HostApp?, Never>?

    let permissions = NativeViewerPermissions(
      dependencies: .init(
        defaults: defaults,
        desktopPermissions: { .init(screenRecording: true, accessibility: true) },
        requestDesktopScreenRecording: {},
        requestDesktopControl: {},
        installedAppURL: { $0 == "Stim Host" ? hostURL : nil },
        probeServerHealth: { _ in
          await withCheckedContinuation { continuation in
            Task { @MainActor in
              resumeProbe = continuation
              probeStarted?.resume()
              probeStarted = nil
            }
          }
        },
        requestStimHostPermissions: { _ in },
        openSystemSettings: { _ in }))

    let hostHealth = try makeHealth(
      host: .init(name: "Stim Host", screenRecording: false, accessibility: false), nativeViewerOpened: false)
    permissions.updateServerHealth(hostHealth, owned: false, netPort: 7787)
    permissions.openStimHostSetup(
      name: "Stim Host", appURL: hostURL, permissions: .init(screenRecording: false, accessibility: false))
    permissions.showsSetup = false

    var pollTask: Task<Void, Never>?
    await withCheckedContinuation { started in
      probeStarted = started
      pollTask = permissions.poll()
    }
    XCTAssertNotNil(pollTask)

    let desktopHealth = try makeHealth(host: nil, nativeViewerOpened: false)
    permissions.updateServerHealth(desktopHealth, owned: true, netPort: 7788)
    XCTAssertEqual(permissions.serverOwner, .desktop)
    XCTAssertNil(permissions.liveHostPermissions)
    XCTAssertEqual(permissions.liveNetPort, 7788)

    resumeProbe?.resume(returning: .init(name: "Stim Host", screenRecording: false, accessibility: false))
    resumeProbe = nil
    await pollTask?.value

    XCTAssertEqual(permissions.serverOwner, .desktop)
    XCTAssertNil(permissions.liveHostPermissions)
    XCTAssertFalse(permissions.showsSetup)
    XCTAssertFalse(defaults.bool(forKey: NativeViewerPermissions.stimHostOfferedKey))

    permissions.updateServerHealth(nil, owned: false, netPort: nil)
    XCTAssertEqual(permissions.serverOwner, .desktop)
    XCTAssertNil(permissions.liveHostPermissions)
    XCTAssertNil(permissions.liveNetPort)
  }
}
