import Foundation
import Testing

@testable import StimKit

@Suite struct StimServerTests {
  @Test func decodesHealthWithEachTailscaleState() throws {
    let stopped = try StimServerCLI.decoder.decode(
      ServerHealth.self,
      from: Data(
        #"{"server":"stim-server","name":"Mac","version":"1.9.0","stim":"1.9.0","protocol":1,"stimHome":"/Users/me/.stim","tailscale":{"state":"not-running","backendState":"Stopped"}}"#
          .utf8))
    #expect(stopped.protocolVersion == 1 && stopped.stimHome == "/Users/me/.stim")
    #expect(!stopped.tailscale.isRunning)
    #expect(stopped.tailscaleRunning == false)
    let unavailable = try StimServerCLI.decoder.decode(
      ServerHealth.self,
      from: Data(
        #"{"server":"stim-server","name":"Mac","version":"1","stim":"1","protocol":1,"stimHome":"/Users/me/.stim","tailscale":{"state":"unavailable","reason":"the network listener is not running"}}"#
          .utf8))
    #expect(unavailable.tailscaleRunning == false)
    #expect(stopped.tailscale.summary == "Tailscale is not running (Stopped).")
    #expect(stopped.route == nil && stopped.nativeViewerOpened == nil)
    let opened = try StimServerCLI.decoder.decode(
      ServerHealth.self,
      from: Data(
        #"{"server":"stim-server","name":"Mac","version":"1","stim":"1","protocol":1,"stimHome":"/Users/me/.stim","tailscale":{"state":"running"},"nativeViewerOpened":true}"#
          .utf8))
    #expect(opened.nativeViewerOpened == true)
    #expect(opened.tailscaleRunning == true)
    let running = try StimServerCLI.decoder.decode(
      TailscaleState.self,
      from: Data(#"{"state":"running","dnsName":"mac.tail1.ts.net"}"#.utf8))
    #expect(running.isRunning && running.dnsName == "mac.tail1.ts.net")
  }

  @Test func decodesServerHealthHostAppWhenPresentNullOrAbsent() throws {
    let withHost = try StimServerCLI.decoder.decode(
      ServerHealth.self,
      from: Data(
        #"{"server":"stim-server","name":"Mac","version":"1","stim":"1","protocol":2,"stimHome":"/Users/me/.stim","tailscale":{"state":"running"},"host":{"name":"Stim Host","screenRecording":false,"accessibility":true}}"#
          .utf8))
    #expect(withHost.host == .init(name: "Stim Host", screenRecording: false, accessibility: true))

    let withNullHost = try StimServerCLI.decoder.decode(
      ServerHealth.self,
      from: Data(
        #"{"server":"stim-server","name":"Mac","version":"1","stim":"1","protocol":2,"stimHome":"/Users/me/.stim","tailscale":{"state":"running"},"host":null}"#
          .utf8))
    #expect(withNullHost.host == nil)

    let withoutHost = try StimServerCLI.decoder.decode(
      ServerHealth.self,
      from: Data(
        #"{"server":"stim-server","name":"Mac","version":"1","stim":"1","protocol":2,"stimHome":"/Users/me/.stim","tailscale":{"state":"running"}}"#
          .utf8))
    #expect(withoutHost.host == nil)
  }

  @Test func decodesReadyHealthWithStartupAndLegacyHealth() throws {
    for startup in [
      "", #","startup":{"state":"ready"}"#, #","startup":{"state":"pending"}"#,
      #","startup":{"state":"degraded","reason":"Old status."}"#, #","startup":{"state":7}"#,
    ] {
      let data = Data(
        #"{"server":"stim-server","name":"Mac","version":"1","stim":"1","protocol":1,"stimHome":"/Users/me/.stim","tailscale":{"state":"running"}\#(startup)}"#
          .utf8)
      let probe = try #require(StimServerCLI.decodeHealth(data, statusCode: 200))
      guard case .ready(let health) = probe else {
        Issue.record("Ready health must permit a server connection")
        return
      }
      #expect(health.stimHome == "/Users/me/.stim" && health.tailscale.isRunning)
    }
  }

  @Test func decodesNotReadyHealthAndKeepsItsHome() {
    let pending = Data(
      #"{"server":"stim-server","name":"Mac","version":"1","stim":"1","protocol":1,"stimHome":"/Users/me/.stim","tailscale":{"state":"running"},"startup":{"state":"pending"}}"#
        .utf8)
    #expect(StimServerCLI.decodeHealth(pending, statusCode: 503) == .notReady(.pending, stimHome: "/Users/me/.stim"))
    let degraded = Data(
      #"{"server":"stim-server","startup":{"state":"degraded","reason":"Volume /Volumes/Work is stalled."}}"#
        .utf8)
    #expect(
      StimServerCLI.decodeHealth(degraded, statusCode: 503)
        == .notReady(.degraded("Volume /Volumes/Work is stalled."), stimHome: nil))
    let other = Data(#"{"server":"other","startup":{"state":"pending"}}"#.utf8)
    #expect(StimServerCLI.decodeHealth(other, statusCode: 503) == nil)
  }

  @Test func treatsUnknownStartupStatesAsDegraded() throws {
    let data = Data(#"{"server":"stim-server","startup":{"state":"recovering"}}"#.utf8)
    #expect(
      StimServerCLI.decodeHealth(data, statusCode: 503)
        == .notReady(.degraded("Unknown server startup state: recovering."), stimHome: nil))
    let ready = Data(
      #"{"server":"stim-server","name":"Mac","version":"1","stim":"1","protocol":1,"stimHome":"/Users/me/.stim","tailscale":{"state":"running"},"startup":{"state":"recovering"}}"#
        .utf8)
    let probe = try #require(StimServerCLI.decodeHealth(ready, statusCode: 200))
    guard case .ready(let health) = probe else {
      Issue.record("HTTP 200 must permit a connection despite an unknown startup state")
      return
    }
    #expect(health.stimHome == "/Users/me/.stim" && health.tailscale.isRunning)
  }

  @Test func recognizesTheDefaultHomeThroughSymlinks() throws {
    let home = FileManager.default.temporaryDirectory.appendingPathComponent("home-\(UUID().uuidString)").path
    defer { try? FileManager.default.removeItem(atPath: home) }
    try FileManager.default.createDirectory(atPath: "\(home)/.stim", withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: "\(home)/link", withDestinationPath: "\(home)/.stim")
    func health(_ stimHome: String) throws -> ServerHealth {
      try StimServerCLI.decoder.decode(
        ServerHealth.self,
        from: Data(
          #"{"server":"stim-server","name":"Mac","version":"1","stim":"1","protocol":1,"stimHome":"\#(stimHome)","tailscale":{"state":"running"}}"#
            .utf8))
    }
    #expect(try health("\(home)/.stim").servesDefaultHome(home: home))
    #expect(try health("\(home)/link").servesDefaultHome(home: home))
    #expect(try !health("\(home)/scratch/stimhome").servesDefaultHome(home: home))
  }

  @Test func namesTheEndpointAndSetupCommandOfEachRoute() throws {
    func route(_ json: String) throws -> ServeRoute {
      try StimServerCLI.decoder.decode(ServeRoute.self, from: Data(json.utf8))
    }
    #expect(try route(#"{"state":"routed","port":443}"#).endpoint(dnsName: "mac.ts.net") == "wss://mac.ts.net")
    #expect(try route(#"{"state":"routed","port":7443}"#).endpoint(dnsName: "mac.ts.net") == "wss://mac.ts.net:7443")
    let funneled = try route(#"{"state":"funneled","ports":[443],"port":7443}"#)
    #expect(funneled.ports == [443])
    #expect(funneled.setupCommand(serverPort: 7787) == "tailscale serve --bg --https=7443 http://127.0.0.1:7787")
  }

  @Test func encodesTheQRPayloadThePhoneParses() throws {
    let code = try StimServerCLI.decoder.decode(
      PairingCode.self,
      from: Data(
        #"{"qr":{"v":2,"name":"Mac","endpoint":"ws://127.0.0.1:7787","pairingToken":"abc_-1","fingerprint":"fp_-9"},"expiresAt":"2026-09-25T05:58:15.563Z"}"#
          .utf8))
    #expect(code.isLocalOnly)
    #expect(code.expiresAt == ISO8601DateFormatter().date(from: "2026-09-25T05:58:15Z")!.addingTimeInterval(0.563))
    let qr = try JSONSerialization.jsonObject(with: Data(code.qrText.utf8)) as? [String: Any]
    #expect(qr?["v"] as? Int == 2)
    #expect(qr?["endpoint"] as? String == "ws://127.0.0.1:7787")
    #expect(qr?["pairingToken"] as? String == "abc_-1")
    #expect(qr?["fingerprint"] as? String == "fp_-9")
    #expect(qr?["name"] as? String == "Mac")
  }

  @Test func readsWhereADevicePairedFromAndItsKey() throws {
    let devices = try StimServerCLI.decoder.decode(
      PairedDeviceList.self,
      from: Data(
        #"""
        {"devices":[
          {"id":"a1","name":"Phone","from":"phone.tail1.ts.net","keyFingerprint":"k1","pairedAt":"2026-09-25T05:00:00.000Z","lastSeenAt":null,"capabilities":["read"]},
          {"id":"b2","name":"Sim","keyFingerprint":"k2","pairedAt":"2026-09-25T05:00:00.000Z","lastSeenAt":"2026-09-25T06:00:00.000Z","capabilities":["read","control"]}
        ],"hostedSessions":[]}
        """#.utf8)
    ).devices
    #expect(devices.map(\.from) == ["phone.tail1.ts.net", nil])
    #expect(devices.map(\.keyFingerprint) == ["k1", "k2"])
    #expect(devices[0].lastSeenAt == nil && devices[1].lastSeenAt != nil)
    #expect(devices.map(\.canControl) == [false, true])
  }

  @Test func separatesDeviceHostAndTestClientsFromBuildClientsAndPhones() throws {
    let devices = try StimServerCLI.decoder.decode(
      PairedDeviceList.self,
      from: Data(
        #"""
        {"devices":[
          {"id":"build","name":"Build Mac","from":"mini","keyFingerprint":"k1","pairedAt":"2026-09-25T05:00:00Z","lastSeenAt":null,"capabilities":["build"]},
          {"id":"host","name":"Device Mac","from":"mini","keyFingerprint":"k1","pairedAt":"2026-09-25T05:00:00Z","lastSeenAt":null,"capabilities":["device-host"]},
          {"id":"phone","name":"Phone","from":"phone","keyFingerprint":"k2","pairedAt":"2026-09-25T05:00:00Z","lastSeenAt":null,"capabilities":["read"]},
          {"id":"tests","name":"Runner","from":"laptop","keyFingerprint":"k3","pairedAt":"2026-09-25T05:00:00Z","lastSeenAt":null,"capabilities":["test"]},
          {"id":"settings","name":"Laptop","from":"laptop","keyFingerprint":"k3","pairedAt":"2026-09-25T05:00:00Z","lastSeenAt":null,"capabilities":["settings"]}
        ]}
        """#.utf8)
    ).devices
    #expect(devices.filter(\.isBuildClient).map(\.id) == ["build"])
    #expect(devices.filter(\.isDeviceHostClient).map(\.id) == ["host"])
    #expect(devices.filter(\.isTestClient).map(\.id) == ["tests"])
    #expect(devices.filter(\.isSettingsClient).map(\.id) == ["settings"])
    #expect(devices.filter(\.isPhone).map(\.id) == ["phone"])
    #expect(!devices.contains { $0.canControl })
  }

  @Test(arguments: [#"{"devices":[]}"#, #"{"devices":[],"unreadable":[]}"#])
  func readsPairingsWithoutUnreadableRows(_ json: String) throws {
    let pairings = try StimServerCLI.decoder.decode(PairedDeviceList.self, from: Data(json.utf8))
    #expect((pairings.unreadable ?? []).isEmpty)
  }

  @Test func readsIndividualUnreadableEntriesAndNewerRegistries() throws {
    let pairings = try StimServerCLI.decoder.decode(
      PairedDeviceList.self,
      from: Data(
        #"""
        {"devices":[{"id":"phone","name":"Phone","keyFingerprint":"k1","pairedAt":"2026-09-25T05:00:00Z","capabilities":["read","control"]}],
         "unreadable":[{"file":"devices.json","index":0,"id":"opaque"},{"file":"devices.json","index":2},
                       {"file":"build-clients.json","version":3}]}
        """#.utf8))
    let unreadable = try #require(pairings.unreadable)
    #expect(pairings.devices.first?.canControl == true)
    #expect(unreadable.map(\.file) == ["devices.json", "devices.json", "build-clients.json"])
    #expect(unreadable.map(\.index) == [0, 2, nil])
    #expect(unreadable.map(\.id) == ["opaque", nil, nil])
    #expect(unreadable.map(\.version) == [nil, nil, 3])
  }
}
