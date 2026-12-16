import Foundation
import StimKit
import XCTest

@testable import StimDesktop

@MainActor final class ServerControllerTests: XCTestCase {
  func testARunningServerThatRefusesDesktopsConnectionIsAProblemButAStartingOneIsNot() throws {
    let health = try JSONDecoder().decode(
      ServerHealth.self,
      from: Data(
        #"{"server":"stim-server","name":"Mac","version":"1","stim":"1","protocol":2,"stimHome":"/server/stim","tailscale":{"state":"running"}}"#
          .utf8))
    let refusal = "The Stim engine 1.42.0 is older than Stim Desktop; run stim engine update"
    XCTAssertEqual(
      ServerController.problem(state: .running(health, owned: true), connectionRefusal: refusal), refusal)
    XCTAssertNil(ServerController.problem(state: .running(health, owned: true), connectionRefusal: nil))
    XCTAssertNil(ServerController.problem(state: .starting, connectionRefusal: refusal))
    XCTAssertEqual(
      ServerController.problem(state: .failed("Port in use."), connectionRefusal: refusal), "Port in use.")
  }

  func testStartupUsesOnlyALiveRecordAndWaitsForOneUntilTheDeadline() throws {
    let record = try JSONDecoder().decode(
      StimdRecord.self,
      from: Data(#"{"format":1,"pid":42,"socket":"/home/run/stimd.sock","build":"3f9a1c0d22e8","version":"1.43.0"}"#.utf8))
    let alive: (StimdRecord) -> Bool = { $0.pid == 42 }
    let dead: (StimdRecord) -> Bool = { _ in false }
    typealias Action = ServerController.StartupAction
    XCTAssertEqual(Action.decide(.found(record), alive: alive, deadlinePassed: true), .use(record))
    XCTAssertEqual(Action.decide(.found(record), alive: dead, deadlinePassed: false), .wait)
    XCTAssertEqual(Action.decide(.missing, alive: alive, deadlinePassed: false), .wait)
    XCTAssertEqual(Action.decide(.unreadable, alive: alive, deadlinePassed: false), .wait)
    XCTAssertEqual(Action.decide(.missing, alive: alive, deadlinePassed: true), .fail)
    XCTAssertEqual(Action.decide(.unknownFormat("update"), alive: alive, deadlinePassed: false), .refuse("update"))
  }

  func testRefreshRecoversAfterAMissedListenerProbeWithoutReconnecting() async throws {
    let records = [
      #"{"pid":42,"socket":"/home/run/stimd.sock","build":"abc","version":"1","netPort":7787}"#,
      #"{"pid":42,"socket":"/home/run/stimd.sock","build":"abc","version":"1"}"#,
    ]
    let health = try JSONDecoder().decode(
      ServerHealth.self,
      from: Data(
        #"{"server":"stim-server","name":"Mac","version":"1","stim":"1","protocol":2,"stimHome":"/server/stim","tailscale":{"state":"running"},"route":{"state":"routed","port":443}}"#
          .utf8))
    actor Listener {
      var missed = false

      func probe(_ health: ServerHealth) -> ServerHealthProbe? {
        if missed { return .ready(health) }
        missed = true
        return nil
      }
    }

    for json in records {
      let record = try JSONDecoder().decode(StimdRecord.self, from: Data(json.utf8))
      let listener = Listener()
      let controller = ServerController(
        stimdReader: { _ in .found(record) }, stimdAlive: { $0 == record },
        healthProbe: { _ in await listener.probe(health) }, reloadsDevices: false)
      controller.adoptRunningForTesting(record, owned: false)
      await controller.netListening(7787)?.value
      guard case .running(let pending, _) = controller.state else { return XCTFail("stimd is still running") }
      XCTAssertNil(pending.tailscaleRunning)
      await controller.refresh()?.value
      XCTAssertEqual(controller.state, .running(health, owned: false))
    }
  }

  func testMissedProbeDoesNotRetryAPortTheHomeNoLongerUses() async throws {
    let record = try JSONDecoder().decode(
      StimdRecord.self,
      from: Data(#"{"pid":42,"socket":"/home/run/stimd.sock","build":"abc","version":"1","netPort":7787}"#.utf8))
    for port in [nil, 7788] {
      var live = record
      let probe = expectation(description: "Only the initial probe")
      let controller = ServerController(
        stimdReader: { _ in .found(live) }, stimdAlive: { _ in true },
        healthProbe: { _ in
          probe.fulfill()
          return nil
        }, reloadsDevices: false)
      controller.adoptRunningForTesting(record, owned: false)
      await controller.netListening(7787)?.value
      live.netPort = port
      await controller.refresh()?.value
      await fulfillment(of: [probe], timeout: 1)
      XCTAssertNil(controller.netPort)
      XCTAssertTrue(controller.isRunning)
    }
  }

  func testNetPortChangeInvalidatesPermissionsPollAndIgnoresSupersededHealthResponses() async throws {
    let record = try JSONDecoder().decode(
      StimdRecord.self,
      from: Data(#"{"format":1,"pid":42,"socket":"/home/run/stimd.sock","build":"3f9a1c0d22e8","version":"1.43.0"}"#.utf8))
    let initialHostHealth = try JSONDecoder().decode(
      ServerHealth.self,
      from: Data(
        #"{"server":"stim-server","name":"Old","version":"1","stim":"1","protocol":2,"stimHome":"/server/stim","tailscale":{"state":"running"},"nativeViewerOpened":false,"host":{"name":"Stim Host","screenRecording":true,"accessibility":true}}"#
          .utf8))
    let staleHostHealth = try JSONDecoder().decode(
      ServerHealth.self,
      from: Data(
        #"{"server":"stim-server","name":"Old","version":"1","stim":"1","protocol":2,"stimHome":"/server/stim","tailscale":{"state":"running"},"nativeViewerOpened":true,"host":{"name":"Stim Host","screenRecording":false,"accessibility":false}}"#
          .utf8))
    let readyHostHealth = try JSONDecoder().decode(
      ServerHealth.self,
      from: Data(
        #"{"server":"stim-server","name":"New","version":"1","stim":"1","protocol":2,"stimHome":"/server/stim","tailscale":{"state":"running"},"nativeViewerOpened":false,"host":{"name":"Stim Host","screenRecording":true,"accessibility":true}}"#
          .utf8))

    let suiteName = "stim.tests.serverController.\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
    defer { defaults.removePersistentDomain(forName: suiteName) }

    actor Gate<T: Sendable> {
      private var started: CheckedContinuation<Void, Never>?
      private var result: CheckedContinuation<T, Never>?
      private var didStart = false

      func suspend() async -> T {
        didStart = true
        started?.resume()
        started = nil
        return await withCheckedContinuation { continuation in
          result = continuation
        }
      }

      func waitUntilStarted() async {
        if didStart { return }
        await withCheckedContinuation { continuation in
          started = continuation
        }
      }

      func resume(with value: T) {
        result?.resume(returning: value)
        result = nil
      }
    }

    actor Counter {
      private var count = 0
      func next() -> Int {
        count += 1
        return count
      }
    }

    let hostAppURL = URL(fileURLWithPath: "/Applications/Stim Host.app")
    let permissionsPollGate = Gate<ServerHealth.HostApp?>()
    let permissions = NativeViewerPermissions(
      dependencies: .init(
        defaults: defaults,
        desktopPermissions: { .init(screenRecording: true, accessibility: true) },
        installedAppURL: { $0 == "Stim Host" ? hostAppURL : nil },
        probeServerHealth: { port in
          if port == 7787 { return await permissionsPollGate.suspend() }
          return nil
        }))

    let port7787Calls = Counter()
    let port7787HealthGate = Gate<ServerHealthProbe?>()
    let port7788HealthGate = Gate<ServerHealthProbe?>()
    let controller = ServerController(
      permissions: permissions,
      stimdReader: { _ in .found(record) },
      stimdAlive: { $0 == record },
      healthProbe: { port in
        switch port {
        case 7787:
          if await port7787Calls.next() == 1 { return .ready(initialHostHealth) }
          return await port7787HealthGate.suspend()
        case 7788: return await port7788HealthGate.suspend()
        case 7789: return .ready(readyHostHealth)
        default: return nil
        }
      },
      reloadsDevices: false)

    // Establish a live Stim Host server on port 7787.
    controller.adoptRunningForTesting(record, owned: false)
    let initialTask = controller.netListening(7787)
    _ = await initialTask?.value
    XCTAssertEqual(permissions.serverOwner, .stimHost(name: "Stim Host", appURL: hostAppURL))
    XCTAssertEqual(permissions.liveNetPort, 7787)

    // Start both a refresh health probe and a permissions sheet poll on port 7787.
    let staleTask = controller.refresh()
    await port7787HealthGate.waitUntilStarted()

    permissions.openStimHostSetup(
      name: "Stim Host", appURL: hostAppURL,
      permissions: .init(screenRecording: true, accessibility: true))
    permissions.showsSetup = false
    let stalePoll = permissions.poll()
    XCTAssertNotNil(stalePoll)
    await permissionsPollGate.waitUntilStarted()

    // Switching to port 7788 invalidates the in-flight permissions poll on 7787 and clears stale host cache.
    let secondTask = controller.netListening(7788)
    await port7788HealthGate.waitUntilStarted()
    XCTAssertEqual(controller.netPort, 7788)
    XCTAssertEqual(permissions.liveNetPort, 7788)
    XCTAssertNil(permissions.liveHostPermissions)

    // Resuming the superseded permissions poll from 7787 must not overwrite host state.
    await permissionsPollGate.resume(with: .init(name: "Stim Host", screenRecording: false, accessibility: false))
    _ = await stalePoll?.value
    XCTAssertNil(permissions.liveHostPermissions)
    XCTAssertTrue(permissions.screenRecording)

    // Resuming the superseded health probe from 7787 with nativeViewerOpened=true must not open setup or consume the prompt.
    await port7787HealthGate.resume(with: .ready(staleHostHealth))
    _ = await staleTask?.value
    XCTAssertFalse(permissions.showsSetup)
    XCTAssertFalse(defaults.bool(forKey: "stimHostViewerPermissionsOffered"))
    XCTAssertEqual(controller.netPort, 7788)

    // Switching to 7789 and failing the superseded 7788 probe (nil) must not clear netPort 7789.
    let thirdTask = controller.netListening(7789)
    _ = await thirdTask?.value
    await port7788HealthGate.resume(with: nil)
    _ = await secondTask?.value
    XCTAssertEqual(controller.netPort, 7789)
    XCTAssertEqual(permissions.liveNetPort, 7789)
    XCTAssertEqual(permissions.liveHostPermissions, .init(screenRecording: true, accessibility: true))
  }
}
