import Foundation
import Testing

@testable import StimKit

@Suite struct WorkspaceServicesTests {
  @Test func decodesDeclaredAndRecordedServicesAndLeavesThemAbsentOnOlderPayloads() throws {
    let payload = #"""
      {
        "environments": [
          {
            "path": "/repo/app",
            "live": false,
            "warnings": [],
            "services": [
              { "name": "api", "running": true, "ports": { "http": 45123, "admin": 45124 }, "stoppedBy": null,
                "dependsOn": ["db"] },
              { "name": "db", "running": false, "ports": {}, "stoppedBy": "idle",
                "teardownFailure": "teardown command exited with status 1", "undeclared": true }
            ]
          },
          { "path": "/repo/older", "live": false, "warnings": [] }
        ]
      }
      """#
    let decoded = try JSONDecoder().decode(StatusPayload.self, from: Data(payload.utf8))
    let services = try #require(decoded.environments.first?.services)
    #expect(services.map(\.name) == ["api", "db"])
    #expect(services[0].sortedPorts.map(\.label) == ["admin", "http"])
    #expect(services[0].dependsOn == ["db"])
    #expect(services[1].teardownFailure != nil)
    #expect(services[0].startable && !services[1].startable)
    #expect(decoded.environments.last?.services == nil)
  }

  @Test func labelsAPendingRequestBeforeTheRecordedState() throws {
    let stopped = WorkspaceService(name: "db", running: false, ports: [:], stoppedBy: "idle")
    #expect(stopped.statusLabel(transition: nil) == "Stopped while idle")
    #expect(stopped.statusLabel(transition: .starting) == "Starting\u{2026}")
    #expect(stopped.tone(transition: nil) == .tertiary)
    let running = WorkspaceService(name: "api", running: true, ports: ["http": 45123], stoppedBy: nil)
    #expect(running.statusLabel(transition: nil) == "Running")
    #expect(running.statusLabel(transition: .stopping) == "Stopping\u{2026}")
    #expect(running.tone(transition: nil) == .success)
  }

  @Test func offersStartAllWhileADeclaredServiceIsStoppedAndStopAllWhileAnyRuns() {
    func service(_ name: String, running: Bool, undeclared: Bool? = nil) -> WorkspaceService {
      WorkspaceService(name: name, running: running, ports: [:], stoppedBy: nil, undeclared: undeclared)
    }
    let mixed = [service("db", running: true), service("api", running: true), service("worker", running: false)]
    #expect(servicesBulkActions(mixed) == [.start, .stop])
    #expect(servicesChanged(by: .start, in: mixed) == ["worker"])
    #expect(servicesChanged(by: .stop, in: mixed) == ["db", "api"])
    #expect(servicesBulkActions(mixed.map { service($0.name, running: true) }) == [.stop])
    #expect(servicesBulkActions(mixed.map { service($0.name, running: false) }) == [.start])
    let leftovers = [service("db", running: true, undeclared: true), service("old", running: false, undeclared: true)]
    #expect(servicesBulkActions(leftovers) == [.stop])
    #expect(servicesChanged(by: .start, in: leftovers + [service("api", running: false)]) == ["api"])
  }

  @Test func showsNoServicesForAPairedMachinesWorkspaceAtTheSamePathAsALocalOne() throws {
    let json = #"""
      {"path":"/Users/dev/app","live":false,"warnings":[],
       "services":[{"name":"api","running":true,"ports":{},"stoppedBy":null}]}
      """#
    let workspace = try JSONDecoder().decode(Workspace.self, from: Data(json.utf8))
    let local = try open(#"["read","control"]"#, all)
    let paired = detailServices(workspace, owner: .paired("fingerprint"), localServer: local)
    #expect(paired.services.isEmpty && !paired.controls)
    let own = detailServices(workspace, owner: .local, localServer: local)
    #expect(own.services.map(\.name) == ["api"] && own.controls)
  }

  @Test func offersServicesControlsOnlyToAControlConnectionWhoseServerAdvertisesBothActions() throws {
    #expect(servicesActionsOffered(try open(#"["read","control"]"#, all)))
    #expect(!servicesActionsOffered(try open(#"["read"]"#, all)))
    #expect(!servicesActionsOffered(try open(#"["read","control"]"#, #"["reload","stop"]"#)))
    #expect(!servicesActionsOffered(try open(#"["read","control"]"#, nil)))
    #expect(!servicesActionsOffered(nil))
  }

  private let all = #"["reload","stop","services-start","services-stop"]"#

  private func open(_ capabilities: String, _ actions: String?) throws -> ServerClient.State {
    let actionsJSON = actions.map { #","actions":\#($0)"# } ?? ""
    let json = #"""
      {"protocol":2,"desktopApi":1,"server":{"id":"f","name":"local","version":"1","stim":"1"},
       "capabilities":\#(capabilities)\#(actionsJSON)}
      """#
    return .open(try JSONDecoder().decode(HelloResult.self, from: Data(json.utf8)))
  }
}
