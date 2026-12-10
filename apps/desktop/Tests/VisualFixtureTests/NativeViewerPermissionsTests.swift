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

  func testAlreadyOfferedDesktopSetupDoesNotSuppressStimHostRemotePrompt() async {
    let hostURL = URL(fileURLWithPath: "/Users/me/Applications/Stim Host.app")
    defaults.set(true, forKey: NativeViewerPermissions.offeredKey)
    var probeCalls = 0
    let permissions = NativeViewerPermissions(
      dependencies: .init(
        defaults: defaults,
        desktopPermissions: { .init(screenRecording: true, accessibility: true) },
        requestDesktopScreenRecording: {},
        requestDesktopControl: {},
        classifyOwner: { _, _ in .stimHost(appURL: hostURL) },
        probeStimHost: { url in
          await MainActor.run { probeCalls += 1 }
          XCTAssertEqual(url, hostURL)
          return .init(screenRecording: false, accessibility: false)
        },
        requestStimHostPermissions: { _ in }))

    await permissions.remoteViewerOpened(serverOwned: false, stimdPid: 42)?.value

    XCTAssertTrue(permissions.showsSetup)
    XCTAssertEqual(permissions.target, .stimHost(hostURL))
    XCTAssertEqual(permissions.serverOwner, .stimHost(appURL: hostURL))
    XCTAssertFalse(permissions.screenRecording)
    XCTAssertFalse(permissions.accessibility)
    XCTAssertEqual(permissions.hostPermissions, .init(screenRecording: false, accessibility: false))
    XCTAssertTrue(defaults.bool(forKey: NativeViewerPermissions.stimHostOfferedKey))
    XCTAssertEqual(probeCalls, 1)

    permissions.showsSetup = false
    await permissions.remoteViewerOpened(serverOwned: false, stimdPid: 42)?.value
    XCTAssertFalse(permissions.showsSetup)
    XCTAssertEqual(probeCalls, 1)
  }

  func testRemoteViewerOpenedDoesNotPromptWhenStimHostAlreadyHasScreenRecording() async {
    let hostURL = URL(fileURLWithPath: "/Users/me/Applications/Stim Host.app")
    var probeCalls = 0
    let permissions = NativeViewerPermissions(
      dependencies: .init(
        defaults: defaults,
        desktopPermissions: { .init(screenRecording: true, accessibility: true) },
        requestDesktopScreenRecording: {},
        requestDesktopControl: {},
        classifyOwner: { _, _ in .stimHost(appURL: hostURL) },
        probeStimHost: { _ in
          await MainActor.run { probeCalls += 1 }
          return .init(screenRecording: true, accessibility: false)
        },
        requestStimHostPermissions: { _ in }))

    await permissions.remoteViewerOpened(serverOwned: false, stimdPid: 42)?.value

    XCTAssertFalse(permissions.showsSetup)
    XCTAssertEqual(permissions.hostPermissions, .init(screenRecording: true, accessibility: false))
    XCTAssertFalse(defaults.bool(forKey: NativeViewerPermissions.stimHostOfferedKey))
    XCTAssertEqual(probeCalls, 1)

    await permissions.remoteViewerOpened(serverOwned: false, stimdPid: 42)?.value
    XCTAssertEqual(probeCalls, 1)
  }

  func testRemoteViewerOpenedTargetsDesktopWithExternalOwnerWhenUnwrapped() async {
    let permissions = NativeViewerPermissions(
      dependencies: .init(
        defaults: defaults,
        desktopPermissions: { .init(screenRecording: false, accessibility: false) },
        requestDesktopScreenRecording: {},
        requestDesktopControl: {},
        classifyOwner: { _, _ in .external },
        probeStimHost: { _ in
          XCTFail("Should not probe Stim Host for an external server")
          return nil
        },
        requestStimHostPermissions: { _ in }))

    await permissions.remoteViewerOpened(serverOwned: false, stimdPid: 99)?.value

    XCTAssertTrue(permissions.showsSetup)
    XCTAssertEqual(permissions.target, .desktop)
    XCTAssertEqual(permissions.serverOwner, .external)
    XCTAssertTrue(defaults.bool(forKey: NativeViewerPermissions.offeredKey))
    XCTAssertFalse(defaults.bool(forKey: NativeViewerPermissions.stimHostOfferedKey))
  }

  func testTargetSwitchingResetsDesktopGrantsAndRoutesStimHostRequests() async {
    let hostURL = URL(fileURLWithPath: "/Applications/Stim Host Dev.app")
    var hostStatus = StimHostPermissions.Status(screenRecording: false, accessibility: false)
    var desktopScreenRequests = 0
    var desktopControlRequests = 0
    var stimHostRequests: [URL] = []

    let permissions = NativeViewerPermissions(
      dependencies: .init(
        defaults: defaults,
        desktopPermissions: { .init(screenRecording: true, accessibility: true) },
        requestDesktopScreenRecording: { desktopScreenRequests += 1 },
        requestDesktopControl: { desktopControlRequests += 1 },
        classifyOwner: { owned, _ in owned ? .desktop : .stimHost(appURL: hostURL) },
        probeStimHost: { _ in await MainActor.run { hostStatus } },
        requestStimHostPermissions: { url in
          await MainActor.run { stimHostRequests.append(url) }
        }))

    permissions.openSetup()
    XCTAssertEqual(permissions.target, .desktop)
    XCTAssertTrue(permissions.screenRecording)
    XCTAssertTrue(permissions.accessibility)

    permissions.openStimHostSetup(appURL: hostURL)
    XCTAssertEqual(permissions.target, .stimHost(hostURL))
    XCTAssertFalse(permissions.screenRecording)
    XCTAssertFalse(permissions.accessibility)

    await permissions.poll()?.value
    XCTAssertFalse(permissions.screenRecording)
    XCTAssertFalse(permissions.accessibility)

    permissions.requestScreenRecording()
    permissions.requestControl()
    try? await Task.sleep(for: .milliseconds(50))
    XCTAssertEqual(desktopScreenRequests, 0)
    XCTAssertEqual(desktopControlRequests, 0)
    XCTAssertEqual(stimHostRequests, [hostURL, hostURL])

    hostStatus = .init(screenRecording: true, accessibility: true)
    await permissions.poll()?.value
    XCTAssertTrue(permissions.screenRecording)
    XCTAssertTrue(permissions.accessibility)
    XCTAssertEqual(permissions.hostPermissions, hostStatus)

    permissions.openSetup()
    XCTAssertEqual(permissions.target, .desktop)
    XCTAssertTrue(permissions.screenRecording)
    permissions.requestScreenRecording()
    XCTAssertEqual(desktopScreenRequests, 1)
  }

  func testRefreshHostPermissionsUpdatesAndClearsWhenOwnerChanges() async {
    let hostURL = URL(fileURLWithPath: "/Users/me/Applications/Stim Host.app")
    var hostStatus = StimHostPermissions.Status(screenRecording: false, accessibility: false)
    let permissions = NativeViewerPermissions(
      dependencies: .init(
        defaults: defaults,
        desktopPermissions: { .init(screenRecording: true, accessibility: true) },
        requestDesktopScreenRecording: {},
        requestDesktopControl: {},
        classifyOwner: { owned, _ in owned ? .desktop : .stimHost(appURL: hostURL) },
        probeStimHost: { _ in await MainActor.run { hostStatus } },
        requestStimHostPermissions: { _ in }))

    await permissions.refreshHostPermissions(serverOwned: false, stimdPid: 42)?.value
    XCTAssertEqual(permissions.serverOwner, .stimHost(appURL: hostURL))
    XCTAssertEqual(permissions.hostPermissions, .init(screenRecording: false, accessibility: false))

    hostStatus = .init(screenRecording: true, accessibility: false)
    await permissions.refreshHostPermissions(serverOwned: false, stimdPid: 42)?.value
    XCTAssertEqual(permissions.hostPermissions, .init(screenRecording: true, accessibility: false))

    await permissions.refreshHostPermissions(serverOwned: true, stimdPid: 42)?.value
    XCTAssertEqual(permissions.serverOwner, .desktop)
    XCTAssertNil(permissions.hostPermissions)
  }
}
