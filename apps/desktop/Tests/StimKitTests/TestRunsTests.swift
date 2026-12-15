import Foundation
import Testing

@testable import StimKit

@Suite struct TestRunsTests {
  static let now = parseTimestamp("2026-12-10T12:00:30.000Z")!

  @Test func decodesRustAndRemoteRunsWithErrorTailAndAbsentTestsOnOlderPayloads() throws {
    let payload = #"""
      {
        "environments": [
          {
            "path": "/repo/rust-crate",
            "live": false,
            "warnings": [],
            "tests": [
              {
                "id": "run-1",
                "kind": "rust",
                "runner": "nextest",
                "command": "cargo nextest run --workspace",
                "status": "running",
                "placement": "remote",
                "machine": "build-mac:7869",
                "startedAt": "2026-12-10T12:00:05.000Z",
                "finishedAt": null,
                "durationMs": null,
                "exitCode": null,
                "errorTail": null
              },
              {
                "id": "run-2",
                "kind": "rust",
                "runner": "cargo",
                "command": "cargo test --lib",
                "status": "failed",
                "placement": "local",
                "machine": null,
                "startedAt": "2026-12-10T11:55:00.000Z",
                "finishedAt": "2026-12-10T11:55:04.250Z",
                "durationMs": 4250,
                "exitCode": 101,
                "errorTail": "test parser::handles_empty ... FAILED\nassertion left == right failed\n"
              }
            ]
          },
          {
            "path": "/repo/older",
            "live": false,
            "warnings": []
          }
        ]
      }
      """#
    let decoded = try JSONDecoder().decode(StatusPayload.self, from: Data(payload.utf8))
    let rust = try #require(decoded.environments.first)
    let runs = try #require(rust.tests)
    #expect(runs.count == 2)

    let running = runs[0]
    #expect(running.id == "run-1")
    #expect(running.status == .running)
    #expect(running.placement == .remote)
    #expect(running.title == "Rust \u{00B7} nextest")
    #expect(running.placementLabel == "on build-mac:7869")
    #expect(running.subtitle == "cargo nextest run --workspace \u{00B7} on build-mac:7869")
    #expect(running.statusLabel == "Running")
    #expect(running.tone == .brand)
    #expect(running.durationLabel(at: Self.now) == "0:25")
    #expect(running.ageLabel(at: Self.now) == nil)
    #expect(running.exitCodeLabel == nil)
    #expect(running.trimmedErrorTail == nil)

    let failed = runs[1]
    #expect(failed.status == .failed)
    #expect(failed.placement == .local)
    #expect(failed.title == "Rust \u{00B7} cargo")
    #expect(failed.placementLabel == "Local")
    #expect(failed.statusLabel == "Failed")
    #expect(failed.tone == .error)
    #expect(failed.durationLabel(at: Self.now) == "4.3s")
    #expect(failed.exitCodeLabel == "exit 101")
    #expect(failed.ageLabel(at: Self.now) == "5m ago")
    #expect(failed.trimmedErrorTail == "test parser::handles_empty ... FAILED\nassertion left == right failed")

    #expect(decoded.environments[1].tests == nil)
    #expect(decoded.environments[1].testSummary == nil)
  }

  @Test func decodesUnknownFutureStatusAndPlacementWithoutFailing() throws {
    let json = #"""
      {
        "path": "/repo/future",
        "live": false,
        "warnings": [],
        "tests": [
          {
            "id": "future-1",
            "kind": "swift",
            "runner": null,
            "command": "swift test",
            "status": "queued",
            "placement": "cloud",
            "machine": null,
            "startedAt": "2026-12-10T12:00:00.000Z",
            "finishedAt": null,
            "durationMs": null,
            "exitCode": null
          }
        ]
      }
      """#
    let workspace = try JSONDecoder().decode(Workspace.self, from: Data(json.utf8))
    let run = try #require(workspace.tests?.first)
    #expect(run.status == .other("queued"))
    #expect(run.placement == .other("cloud"))
    #expect(run.title == "Swift")
    #expect(run.statusLabel == "Queued")
    #expect(run.tone == .tertiary)
    #expect(run.placementLabel == "Cloud")
  }

  @Test func formatsTitlesDurationsAndRemoteFallback() {
    let vitest = TestRun(
      id: "1", kind: "js", runner: "vitest", command: "pnpm test", status: .passed, placement: .local,
      startedAt: "2026-12-10T11:59:00.000Z", finishedAt: "2026-12-10T11:59:00.420Z", durationMs: 420, exitCode: 0)
    #expect(vitest.title == "JS \u{00B7} vitest")
    #expect(vitest.durationLabel(at: Self.now) == "420ms")
    #expect(vitest.tone == .success)
    #expect(vitest.exitCodeLabel == nil)

    let cancelled = TestRun(
      id: "2", kind: nil, runner: "jest", command: "jest", status: .cancelled, placement: .remote, machine: nil,
      startedAt: "2026-12-10T11:50:00.000Z", finishedAt: "2026-12-10T11:51:35.000Z", durationMs: 95_000, exitCode: 130,
      errorTail: "interrupted")
    #expect(cancelled.title == "jest")
    #expect(cancelled.placementLabel == "Remote")
    #expect(cancelled.durationLabel(at: Self.now) == "1m 35s")
    #expect(cancelled.tone == .warning)
    #expect(cancelled.trimmedErrorTail == nil)

    let bare = TestRun(
      id: "3", kind: nil, runner: nil, command: "", status: .passed, placement: .local,
      startedAt: "2026-12-10T11:58:00.000Z", durationMs: 18_400)
    #expect(bare.title == "Tests")
    #expect(bare.subtitle == "Local")
    #expect(bare.durationLabel(at: Self.now) == "18s")
  }

  @Test func summarizesRunningBeforeFailedAndClearsAfterPassingRun() throws {
    let runningRust = TestRun(
      id: "r1", kind: "rust", runner: "nextest", command: "cargo nextest run", status: .running, placement: .remote,
      machine: "mac-mini:7443", startedAt: "2026-12-10T12:00:10.000Z")
    let runningJs = TestRun(
      id: "r2", kind: "js", runner: "vitest", command: "pnpm test", status: .running, placement: .local,
      startedAt: "2026-12-10T12:00:00.000Z")
    let failedRust = TestRun(
      id: "f1", kind: "rust", runner: "cargo", command: "cargo test", status: .failed, placement: .local,
      startedAt: "2026-12-10T11:55:00.000Z", durationMs: 3200, exitCode: 101)
    let passedRust = TestRun(
      id: "p1", kind: "rust", runner: "cargo", command: "cargo test", status: .passed, placement: .local,
      startedAt: "2026-12-10T11:58:00.000Z", durationMs: 2800, exitCode: 0)

    let multiRunning = try #require(TestRunSummary.summarize([failedRust, runningRust, runningJs]))
    #expect(multiRunning.runningCount == 2)
    #expect(multiRunning.tone == .brand)
    #expect(multiRunning.text == "Rust \u{00B7} nextest running +1")
    #expect(multiRunning.label == "Rust \u{00B7} nextest running on mac-mini +1")

    let latestFailed = try #require(TestRunSummary.summarize([failedRust, passedRust]))
    #expect(latestFailed.runningCount == 0)
    #expect(latestFailed.tone == .error)
    #expect(latestFailed.text == "Rust \u{00B7} cargo failed")
    #expect(latestFailed.label == "Rust \u{00B7} cargo failed (exit 101)")

    #expect(TestRunSummary.summarize([passedRust, failedRust]) == nil)
  }

  @Test func worktreePageAggregatesAndIncludesTestSummaryInRowSummary() throws {
    let json = #"""
      [
        {
          "path": "/checkout/crates/core",
          "live": false,
          "warnings": [],
          "worktree": { "path": "/checkout", "branch": "feat/rust-tests" },
          "tests": [
            {
              "id": "t-running",
              "kind": "rust",
              "runner": "nextest",
              "command": "cargo nextest run",
              "status": "running",
              "placement": "local",
              "machine": null,
              "startedAt": "2026-12-10T12:00:10.000Z",
              "finishedAt": null,
              "durationMs": null,
              "exitCode": null
            }
          ]
        },
        {
          "path": "/checkout/apps/web",
          "live": false,
          "warnings": [],
          "worktree": { "path": "/checkout", "branch": "feat/rust-tests" },
          "tests": [
            {
              "id": "t-passed",
              "kind": "js",
              "runner": "vitest",
              "command": "pnpm test",
              "status": "passed",
              "placement": "local",
              "machine": null,
              "startedAt": "2026-12-10T12:00:20.000Z",
              "finishedAt": "2026-12-10T12:00:22.000Z",
              "durationMs": 2000,
              "exitCode": 0
            }
          ]
        }
      ]
      """#
    let envs = try JSONDecoder().decode([Workspace].self, from: Data(json.utf8))
    let page = try #require(WorktreePage(path: "/checkout/crates/core", environments: envs))
    #expect(page.testRuns.map(\.id) == ["t-running", "t-passed"])
    let summary = page.rowSummary(now: Self.now, subtitle: nil, showsGit: false)
    #expect(summary.testSummary?.text == "Rust \u{00B7} nextest running")
    #expect(summary.visibleTestSummary?.text == "Rust \u{00B7} nextest running")
    #expect(summary.label.contains("Rust \u{00B7} nextest running"))
  }

  @Test func singleWorkspaceAndUnifiedRowsRespectBuildPrecedenceInSummaryAndVoiceOver() throws {
    let rustOnlyJson = #"""
      {
        "path": "/dev/rust-crate",
        "live": false,
        "warnings": [],
        "tests": [
          {
            "id": "t-running",
            "kind": "rust",
            "runner": "nextest",
            "command": "cargo nextest run",
            "status": "running",
            "placement": "local",
            "machine": null,
            "startedAt": "2026-12-10T12:00:10.000Z",
            "finishedAt": null,
            "durationMs": null,
            "exitCode": null
          }
        ]
      }
      """#
    let rustOnly = try JSONDecoder().decode(Workspace.self, from: Data(rustOnlyJson.utf8))
    #expect(rustOnly.visibleTestSummary(now: Self.now)?.text == "Rust \u{00B7} nextest running")
    #expect(rustOnly.rowLabel(now: Self.now, folder: nil, showsGit: false).contains("Rust \u{00B7} nextest running"))

    let buildingJson = #"""
      {
        "path": "/dev/app",
        "live": false,
        "warnings": [],
        "build": {
          "platform": "ios",
          "slot": "default",
          "state": "running",
          "phase": "pods",
          "startedAt": "2026-12-10T12:00:00.000Z",
          "phaseStartedAt": "2026-12-10T12:00:00.000Z",
          "basis": 0
        },
        "tests": [
          {
            "id": "t-failed",
            "kind": "rust",
            "runner": "cargo",
            "command": "cargo test",
            "status": "failed",
            "placement": "local",
            "machine": null,
            "startedAt": "2026-12-10T11:55:00.000Z",
            "finishedAt": "2026-12-10T11:55:03.000Z",
            "durationMs": 3000,
            "exitCode": 101
          }
        ]
      }
      """#
    let building = try JSONDecoder().decode(Workspace.self, from: Data(buildingJson.utf8))
    #expect(building.testSummary?.text == "Rust \u{00B7} cargo failed")
    #expect(building.visibleTestSummary(now: Self.now) == nil)
    #expect(!building.rowLabel(now: Self.now, folder: nil, showsGit: false).contains("Rust \u{00B7} cargo failed"))

    let page = try #require(WorktreePage(path: "/dev/app", environments: [building]))
    let unified = page.rowSummary(now: Self.now, subtitle: nil, showsGit: false)
    #expect(unified.visibleTestSummary == nil)
    #expect(!unified.label.contains("Rust \u{00B7} cargo failed"))

    let webFailedJson = #"""
      {
        "path": "/dev/web-app",
        "live": true,
        "warnings": [],
        "web": {
          "running": true,
          "url": "http://localhost:8081",
          "headless": true,
          "viewport": "1280x800",
          "profile": "default",
          "page": {
            "state": "failed",
            "url": "http://localhost:8081",
            "error": "ERR_CONNECTION_REFUSED"
          }
        },
        "tests": [
          {
            "id": "t-running",
            "kind": "rust",
            "runner": "nextest",
            "command": "cargo nextest run",
            "status": "running",
            "placement": "local",
            "machine": null,
            "startedAt": "2026-12-10T12:00:10.000Z",
            "finishedAt": null,
            "durationMs": null,
            "exitCode": null
          }
        ]
      }
      """#
    let webFailed = try JSONDecoder().decode(Workspace.self, from: Data(webFailedJson.utf8))
    #expect(webFailed.platformStates(now: Self.now).contains { $0.platform == "web" && $0.kind == .failed })
    #expect(webFailed.visibleTestSummary(now: Self.now)?.text == "Rust \u{00B7} nextest running")
    #expect(webFailed.rowLabel(now: Self.now, folder: nil, showsGit: false).contains("Rust \u{00B7} nextest running"))
  }
}
