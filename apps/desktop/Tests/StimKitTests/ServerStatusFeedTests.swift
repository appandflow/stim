import Foundation
import Testing

@testable import StimKit

@Suite @MainActor struct ServerStatusFeedTests {
  private let hello: JSONValue = .object([
    "protocol": .number(1), "desktopApi": .number(1),
    "server": .object(["name": .string("Mac"), "version": .string("1.20.0"), "stim": .string("1.20.0")]),
    "capabilities": .array([.string("read")]), "device": .object(["id": .string("d1"), "name": .string("Stim Desktop")]),
  ])

  private func workspaces(_ paths: [String], seq: Int = 0, subscription: String = "s1") -> [String: JSONValue] {
    let summaries: [JSONValue] = paths.map {
      .object([
        "path": .string($0), "live": .bool(false), "warnings": .array([]), "issues": .array([]),
        "memoryMb": .number(0),
      ])
    }
    return [
      "event": .string("workspaces"), "subscription": .string(subscription), "seq": .number(Double(seq)),
      "snapshot": .object([
        "workspaces": .array(summaries), "worktrees": .array([]),
        "archived": .object(["count": .number(0), "bytes": .number(0), "newest": .array([])]),
      ]),
    ]
  }

  private func machine(live: Int, subscription: String = "s2") -> [String: JSONValue] {
    [
      "event": .string("machine"), "subscription": .string(subscription), "seq": .number(0),
      "machine": .object([
        "capacity": .object([
          "liveCount": .number(Double(live)), "committedMb": .number(0), "totalMemoryMb": .number(0),
          "overCapacity": .bool(false),
        ]),
        "machine": .null, "deviceLeases": .array([]), "simctlAvailable": .bool(true), "maintenance": .null,
      ]),
    ]
  }

  private func archive(_ id: String) -> JSONValue {
    .object([
      "id": .string(id), "projectRoot": .string("/w/\(id)"), "project": .string(id), "workspace": .string("\(id)--0"),
      "worktree": .object([:]), "removedAt": .string("2026-10-01T00:00:00Z"), "removedBy": .string("gc"),
      "builds": .object(["count": .number(0), "last": .null, "lastErrorCount": .number(0)]), "agents": .array([]),
      "bytes": .object([
        "logs": .number(0), "recordings": .number(0), "agentActions": .number(0), "record": .number(1),
        "total": .number(1),
      ]), "expires": .object([:]), "version": .number(1),
    ])
  }

  private func subscribe(_ socket: FakeTransport, workspaces: String = "s1", machine: String = "s2") async {
    socket.answer("workspaces.subscribe", .object(["subscription": .string(workspaces)]))
    socket.answer("machine.subscribe", .object(["subscription": .string(machine)]))
    await settle()
  }

  private func openClient(
    endpoint: URL = URL(fileURLWithPath: "/tmp/stim/server/local.sock"),
    retries: Box<[@MainActor () -> Void]> = Box([]), transports: Box<[FakeTransport]> = Box([])
  ) async throws -> (ServerClient, FakeTransport) {
    var transport: FakeTransport?
    let client = ServerClient(
      endpoint: endpoint, clientName: "Stim Desktop", clientVersion: "1",
      transport: { _, onEvent in
        let next = FakeTransport(onEvent: onEvent)
        transport = next
        transports.value.append(next)
        return next
      },
      scheduler: { _, work in
        retries.value.append(work)
        return {}
      })
    client.start()
    await settle()
    let socket = try #require(transport)
    socket.answer("hello", hello)
    await settle()
    return (client, socket)
  }

  private final class Box<Value> {
    var value: Value
    init(_ value: Value) { self.value = value }
  }

  private final class Recorder {
    var payloads: [StatusPayload] = []
    var delivering: [Bool] = []
    var errors: [String] = []
    var live: [Int] { payloads.map { $0.capacity?.liveCount ?? -1 } }
    var paths: [[String]] { payloads.map { $0.environments.map(\.path) } }
  }

  @MainActor private final class Sleeps {
    private var waiting: [CheckedContinuation<Void, Never>] = []
    private(set) var durations: [Duration] = []

    func sleep(_ duration: Duration) async {
      durations.append(duration)
      await withCheckedContinuation { waiting.append($0) }
    }

    func wake() {
      for continuation in waiting { continuation.resume() }
      waiting = []
    }
  }

  private func feed(
    _ recorder: Recorder, sleep: @escaping (Duration) async -> Void = { try? await Task.sleep(for: $0) }
  ) -> ServerStatusFeed {
    ServerStatusFeed(
      sleep: sleep,
      onPayload: { result, _, _ in
        switch result {
        case .success(let payload): recorder.payloads.append(payload)
        case .failure(let error): recorder.errors.append(error.localizedDescription)
        }
      },
      onDelivering: { recorder.delivering.append($0) })
  }

  private func until(_ condition: () -> Bool) async -> Bool {
    for _ in 0..<400 {
      if condition() { return true }
      try? await Task.sleep(nanoseconds: 5_000_000)
    }
    return condition()
  }

  @Test func theWorkspaceListAndMachineReachTheStoreAndMarkTheFeedDelivering() async throws {
    let (client, socket) = try await openClient()
    defer { client.stop() }
    let recorder = Recorder()
    let feed = feed(recorder)
    feed.use(client)
    await settle()
    #expect(socket.sent.compactMap { $0["method"]?.string }.suffix(2) == ["workspaces.subscribe", "machine.subscribe"])
    await subscribe(socket)
    #expect(recorder.delivering.isEmpty)

    socket.reply(workspaces(["/w/a"]))
    #expect(await until { recorder.paths.last == ["/w/a"] })
    #expect(recorder.delivering == [true])
    socket.reply(machine(live: 3))
    #expect(await until { recorder.live.last == 3 })
    socket.reply([
      "event": .string("workspaces"), "subscription": .string("s1"), "seq": .number(1),
      "workspaces": .object(["upsert": .array([]), "remove": .array([.string("/w/a")])]),
    ])
    #expect(await until { recorder.paths.last == [] })
    #expect(recorder.delivering == [true])
  }

  @Test func changesThatArriveTogetherShareOnePayload() async throws {
    let (client, socket) = try await openClient()
    defer { client.stop() }
    let recorder = Recorder()
    let feed = feed(recorder)
    feed.use(client)
    await settle()
    await subscribe(socket)
    socket.reply(workspaces(["/w/a"]))
    #expect(await until { recorder.paths == [["/w/a"]] })

    socket.reply([
      "event": .string("workspaces"), "subscription": .string("s1"), "seq": .number(1),
      "workspaces": .object(["upsert": .array([]), "remove": .array([.string("/w/a")])]),
    ])
    socket.reply(machine(live: 3))
    #expect(await until { recorder.live.last == 3 })
    #expect(recorder.paths == [["/w/a"], []])
  }

  @Test func aHiddenAppGetsItsChangesLaterOrOnceItIsVisible() async throws {
    let (client, socket) = try await openClient()
    defer { client.stop() }
    let recorder = Recorder()
    let sleeps = Sleeps()
    let feed = feed(recorder, sleep: { await sleeps.sleep($0) })
    feed.use(client)
    await settle()
    await subscribe(socket)
    socket.reply(workspaces(["/w/a"]))
    #expect(await until { recorder.delivering == [true] })

    feed.isVisible = false
    socket.reply(machine(live: 3))
    #expect(await until { sleeps.durations == [.seconds(3)] })
    #expect(recorder.live == [-1])
    sleeps.wake()
    #expect(await until { recorder.live == [-1, 3] })

    socket.reply(machine(live: 4))
    #expect(await until { sleeps.durations.count == 2 })
    #expect(recorder.live == [-1, 3])
    feed.isVisible = true
    #expect(await until { recorder.live == [-1, 3, 4] })
    sleeps.wake()
  }

  @Test func aHiddenAppStillGetsEachPhaseOfARunningBuild() async throws {
    let (client, socket) = try await openClient()
    defer { client.stop() }
    let recorder = Recorder()
    let sleeps = Sleeps()
    let feed = feed(recorder, sleep: { await sleeps.sleep($0) })
    feed.isVisible = false
    feed.use(client)
    await settle()
    await subscribe(socket)
    var snapshot = workspaces([])
    snapshot["snapshot"] = .object([
      "workspaces": .array([
        .object([
          "path": .string("/w/a"), "live": .bool(true), "warnings": .array([]), "issues": .array([]),
          "memoryMb": .number(0),
          "build": .object([
            "state": .string("running"), "platform": .string("ios"), "slot": .string("default"), "basis": .number(0),
            "phase": .string("compile"),
            "startedAt": .string("2026-10-01T00:00:00Z"), "phaseStartedAt": .string("2026-10-01T00:00:00Z"),
            "elapsedMs": .number(0),
          ]),
        ])
      ]), "worktrees": .array([]),
      "archived": .object(["count": .number(0), "bytes": .number(0), "newest": .array([])]),
    ])
    socket.reply(snapshot)
    #expect(await until { recorder.payloads.last?.environments.first?.build?.isRunning == true })

    socket.reply(machine(live: 3))
    #expect(await until { sleeps.durations == [.milliseconds(100)] })
    sleeps.wake()
  }

  @Test(arguments: ["workspaces", "machine"])
  func aFailedViewStaysUnavailableUntilThatViewRecovers(_ failed: String) async throws {
    let retries = Box<[@MainActor () -> Void]>([])
    let (client, socket) = try await openClient(retries: retries)
    defer { client.stop() }
    let recorder = Recorder()
    let feed = feed(recorder)
    feed.use(client)
    await settle()
    await subscribe(socket)
    socket.reply(workspaces(["/w/a"]))
    socket.reply(machine(live: 3))
    #expect(await until { recorder.live.last == 3 })
    socket.reply([
      "event": .string("error"), "subscription": .string(failed == "workspaces" ? "s1" : "s2"),
      "error": .object(["code": .string("status-failed"), "message": .string("the status view exited")]),
    ])
    #expect(await until { recorder.delivering == [true, false] })
    #expect(recorder.errors == ["the status view exited"])
    let count = recorder.payloads.count
    if failed == "workspaces" { socket.reply(machine(live: 9)) } else { socket.reply(workspaces(["/w/new"], seq: 1)) }
    await settle()
    #expect(recorder.payloads.count == count)
    #expect(recorder.delivering == [true, false])

    let retry = try #require(retries.value.first)
    retry()
    await settle()
    socket.answer("\(failed).subscribe", .object(["subscription": .string("s3")]))
    await settle()
    if failed == "workspaces" {
      socket.reply(workspaces(["/w/b"], subscription: "s3"))
    } else {
      var invalid = machine(live: 3, subscription: "s3")
      invalid["machine"] = .null
      socket.reply(invalid)
      await settle()
      #expect(recorder.delivering == [true, false])
      socket.reply(machine(live: 3, subscription: "s3"))
    }
    #expect(await until { recorder.paths.last == [failed == "workspaces" ? "/w/b" : "/w/new"] })
    #expect(recorder.delivering == [true, false, true])
  }

  @Test func aServerWithoutTheViewsReportsTheirErrors() async throws {
    let (client, socket) = try await openClient()
    defer { client.stop() }
    let recorder = Recorder()
    let feed = feed(recorder)
    feed.use(client)
    await settle()
    socket.refuse("workspaces.subscribe", code: "unknown-method")
    socket.refuse("machine.subscribe", code: "unknown-method")
    await settle()
    try? await Task.sleep(nanoseconds: 50_000_000)
    #expect(recorder.payloads.isEmpty)
    #expect(!recorder.errors.isEmpty)
    #expect(recorder.delivering.allSatisfy { !$0 })
  }

  @Test func aMissedEventSubscribesAgainWithoutLeavingTheServer() async throws {
    let (client, socket) = try await openClient()
    defer { client.stop() }
    let recorder = Recorder()
    let feed = feed(recorder)
    feed.use(client)
    await settle()
    await subscribe(socket)
    socket.reply(workspaces(["/w/a"]))
    #expect(await until { recorder.delivering == [true] })
    let before = socket.sent.filter { $0["method"] == .string("workspaces.subscribe") }.count

    socket.reply([
      "event": .string("workspaces"), "subscription": .string("s1"), "seq": .number(3),
      "workspaces": .object(["upsert": .array([]), "remove": .array([.string("/w/a")])]),
    ])
    #expect(await until { socket.sent.filter { $0["method"] == .string("workspaces.subscribe") }.count == before + 1 })
    await subscribe(socket, workspaces: "s3", machine: "s4")
    socket.reply(workspaces(["/w/c"], subscription: "s3"))
    #expect(await until { recorder.paths.last == ["/w/c"] })
    #expect(recorder.delivering == [true])
  }

  @Test func reconnectWaitsForNewWorkspacesBeforeCombiningMachineViews() async throws {
    let transports = Box<[FakeTransport]>([])
    let (client, first) = try await openClient(transports: transports)
    defer { client.stop() }
    let recorder = Recorder()
    let sleeps = Sleeps()
    let feed = feed(recorder, sleep: { await sleeps.sleep($0) })
    feed.use(client)
    await settle()
    await subscribe(first)
    first.reply(workspaces(["/removed"]))
    #expect(await until { recorder.paths.last == ["/removed"] })
    first.reply(machine(live: 3))
    #expect(await until { sleeps.durations.count == 1 })
    let count = recorder.payloads.count

    client.stop()
    client.start()
    #expect(await until { transports.value.count == 2 })
    let second = try #require(transports.value.last)
    second.answer("hello", hello)
    await settle()
    sleeps.wake()
    await settle()
    #expect(recorder.payloads.count == count)
    await subscribe(second)
    second.reply(machine(live: 0))
    await settle()
    #expect(recorder.payloads.count == count)
    second.reply(workspaces([]))
    #expect(await until { recorder.paths.last == [] })
    #expect(recorder.errors.isEmpty)
  }

  @Test func theShownWorkspaceCarriesItsFullEnvironment() async throws {
    let (client, socket) = try await openClient()
    defer { client.stop() }
    let recorder = Recorder()
    let feed = feed(recorder)
    feed.use(client)
    await settle()
    await subscribe(socket)
    socket.reply(workspaces(["/w/a"]))
    #expect(await until { recorder.delivering == [true] })

    feed.follow(["/w/a"])
    await settle()
    let request = try #require(socket.sent.last { $0["method"] == .string("workspace.subscribe") })
    #expect(request["params"] == .object(["workspace": .string("/w/a")]))
    socket.answer("workspace.subscribe", .object(["subscription": .string("s3")]))
    await settle()
    socket.reply([
      "event": .string("workspace"), "subscription": .string("s3"), "seq": .number(0),
      "environment": .object([
        "path": .string("/w/a"), "live": .bool(false), "warnings": .array([]), "issues": .array([]),
        "memoryMb": .number(0), "logs": .object(["dir": .string("/logs"), "errorsSinceMarker": .number(4)]),
      ]),
    ])
    #expect(await until { recorder.payloads.last?.environments.first?.logs?.dir == "/logs" })

    feed.follow([])
    #expect(await until { recorder.payloads.last?.environments.first?.logs == nil })
  }

  /// Answers a paired server's archive pages from `page` until the feed reports an error or `limit` pages were sent,
  /// and returns how many pages it answered.
  private func pageArchives(limit: Int, page: (Int) -> JSONValue) async throws -> (pages: Int, errors: [String]) {
    let (client, socket) = try await openClient(endpoint: URL(string: "ws://100.64.0.2:7787")!)
    defer { client.stop() }
    let recorder = Recorder()
    let feed = feed(recorder)
    feed.use(client)
    await settle()
    await subscribe(socket)
    socket.reply(workspaces(["/w/a"]))
    var answered = 0
    while answered < limit {
      let requested = await until {
        !recorder.errors.isEmpty || socket.sent.filter { $0["method"] == .string("archived.list") }.count > answered
      }
      guard requested, recorder.errors.isEmpty else { break }
      answered += 1
      socket.answer("archived.list", page(answered))
    }
    _ = await until { !recorder.errors.isEmpty }
    return (answered, recorder.errors)
  }

  @Test func aPairedServerWorkspaceListOverTheLimitIsDroppedAndReported() async throws {
    let (client, socket) = try await openClient(endpoint: URL(string: "ws://100.64.0.2:7787")!)
    defer { client.stop() }
    let recorder = Recorder()
    let feed = feed(recorder)
    feed.use(client)
    await settle()
    await subscribe(socket)
    socket.reply(workspaces((0...10_000).map { "/w/\($0)" }))
    #expect(await until { !recorder.errors.isEmpty })
    #expect(recorder.errors == ["The paired server's workspace list is too large."])
    #expect(recorder.payloads.isEmpty)
    #expect(recorder.delivering.allSatisfy { !$0 })
  }

  @Test func aPairedServerThatRepeatsItsArchiveCursorFailsTheRead() async throws {
    let read = try await pageArchives(limit: 10) { _ in
      .object(["archived": .array([archive("a")]), "usage": .null, "next": .string("same")])
    }
    #expect(read.pages == 2)
    #expect(read.errors == ["The paired server's archive list is too long."])
  }

  @Test func aPairedServerArchiveReadStopsAtItsByteBudget() async throws {
    let large = String(repeating: "x", count: 4 * 1024 * 1024)
    let read = try await pageArchives(limit: 20) { index in
      .object([
        "archived": .array([.object(["id": .string("a\(index)"), "project": .string(large)])]),
        "usage": .null, "next": .string("c\(index)"),
      ])
    }
    #expect(read.pages == 8)
    #expect(read.errors == ["The paired server's archive list is too long."])
  }

  @Test func aPairedServerArchiveReadStopsAtItsPageBudget() async throws {
    let read = try await pageArchives(limit: 600) { index in
      .object(["archived": .array([]), "usage": .null, "next": .string("c\(index)")])
    }
    #expect(read.pages == 500)
    #expect(read.errors == ["The paired server's archive list is too long."])
  }

  @Test func archivesAreReadInPagesAndRetainedUntilAFailedRefreshRecovers() async throws {
    let (client, socket) = try await openClient()
    defer { client.stop() }
    let recorder = Recorder()
    let feed = feed(recorder)
    feed.use(client)
    await settle()
    await subscribe(socket)
    socket.reply(workspaces(["/w/a"]))
    #expect(await until { socket.sent.contains { $0["method"] == .string("archived.list") } })
    let usage: JSONValue = .object([
      "count": .number(2), "bytes": .number(2),
      "byKind": .object(["logs": .number(0), "recordings": .number(0), "agentActions": .number(0), "record": .number(2)]),
    ])
    socket.answer(
      "archived.list", .object(["archived": .array([archive("b")]), "usage": usage, "next": .string("cursor")]))
    #expect(
      await until {
        socket.sent.last { $0["method"] == .string("archived.list") }?["params"]
          == .object(["before": .string("cursor")])
      })
    socket.answer("archived.list", .object(["archived": .array([archive("a")]), "usage": usage, "next": .null]))
    #expect(await until { recorder.payloads.last?.archived?.map(\.id) == ["b", "a"] })
    feed.refresh()
    await settle()
    await subscribe(socket, workspaces: "s3", machine: "s4")
    socket.reply(workspaces(["/w/new"], subscription: "s3"))
    #expect(await until { recorder.paths.last == ["/w/new"] })
    #expect(recorder.payloads.last?.archived?.map(\.id) == ["b", "a"])
    #expect(await until { socket.sent.filter { $0["method"] == .string("archived.list") }.count == 3 })
    socket.refuse("archived.list", code: "archive-unavailable")
    #expect(await until { recorder.errors.count == 1 })
    #expect(recorder.payloads.last?.archived?.map(\.id) == ["b", "a"])
    #expect(recorder.delivering == [true, false])

    socket.reply(workspaces(["/w/newer"], seq: 1, subscription: "s3"))
    #expect(await until { socket.sent.filter { $0["method"] == .string("archived.list") }.count == 4 })
    await settle()
    #expect(recorder.paths.last == ["/w/new"])
    socket.answer("archived.list", .object(["archived": .array([]), "usage": usage, "next": .null]))
    #expect(await until { recorder.payloads.last?.archived?.isEmpty == true })
    #expect(recorder.paths.last == ["/w/newer"])
    #expect(recorder.delivering == [true, false, true])
  }

  @Test func reconnectRetainsArchivesForTheSameClientWithoutReusingAnotherClientsData() async throws {
    let transports = Box<[FakeTransport]>([])
    let (client, first) = try await openClient(transports: transports)
    defer { client.stop() }
    let recorder = Recorder()
    let feed = feed(recorder)
    feed.use(client)
    await settle()
    await subscribe(first)
    first.reply(workspaces(["/w/a"]))
    #expect(await until { first.sent.contains { $0["method"] == .string("archived.list") } })
    first.answer("archived.list", .object(["archived": .array([archive("a")]), "next": .null]))
    #expect(await until { recorder.payloads.last?.archived?.map(\.id) == ["a"] })

    feed.use(nil)
    client.stop()
    client.start()
    #expect(await until { transports.value.count == 2 })
    let second = try #require(transports.value.last)
    second.answer("hello", hello)
    #expect(await until { client.isOpen })
    feed.use(client)
    await settle()
    await subscribe(second)
    second.reply(workspaces(["/w/new"]))
    #expect(await until { recorder.paths.last == ["/w/new"] })
    #expect(recorder.payloads.last?.archived?.map(\.id) == ["a"])

    let (other, socket) = try await openClient()
    defer { other.stop() }
    feed.use(other)
    await settle()
    await subscribe(socket)
    socket.reply(workspaces(["/other"]))
    #expect(await until { recorder.paths.last == ["/other"] })
    #expect(recorder.payloads.last?.archived == nil)
  }

  @Test func aFailedArchivesReadIsRetriedWhenTheViewsComeBack() async throws {
    let retries = Box<[@MainActor () -> Void]>([])
    let (client, socket) = try await openClient(retries: retries)
    defer { client.stop() }
    let feed = feed(Recorder())
    feed.use(client)
    await settle()
    await subscribe(socket)
    socket.reply(workspaces(["/w/a"]))
    let reads = { socket.sent.filter { $0["method"] == .string("archived.list") }.count }
    #expect(await until { reads() == 1 })
    socket.refuse("archived.list", code: "status-failed")
    socket.reply([
      "event": .string("error"), "subscription": .string("s1"),
      "error": .object(["code": .string("status-failed"), "message": .string("the status worker exited")]),
    ])
    await settle()

    let retry = try #require(retries.value.first)
    retry()
    await settle()
    socket.answer("workspaces.subscribe", .object(["subscription": .string("s3")]))
    await settle()
    socket.reply(workspaces(["/w/a"], subscription: "s3"))
    #expect(await until { reads() == 2 })
  }

  @Test func aSupersededArchivesReadDoesNotRestartTheNewerOne() async throws {
    let (client, socket) = try await openClient()
    defer { client.stop() }
    let feed = feed(Recorder())
    feed.use(client)
    await settle()
    await subscribe(socket)
    socket.reply(workspaces(["/w/a"]))
    let reads = { socket.sent.filter { $0["method"] == .string("archived.list") }.count }
    #expect(await until { reads() == 1 })
    func change(_ seq: Int, count: Int) -> [String: JSONValue] {
      [
        "event": .string("workspaces"), "subscription": .string("s1"), "seq": .number(Double(seq)),
        "archived": .object(["count": .number(Double(count)), "bytes": .number(0), "newest": .array([])]),
      ]
    }
    socket.reply(change(1, count: 1))
    #expect(await until { reads() == 2 })
    socket.reply([
      "event": .string("workspaces"), "subscription": .string("s1"), "seq": .number(2),
      "workspaces": .object(["upsert": .array([]), "remove": .array([])]),
    ])
    await settle()
    try? await Task.sleep(nanoseconds: 50_000_000)
    #expect(reads() == 2)
  }

  @Test func losingTheServerStopsDeliveryAndRejectsLatePayloads() async throws {
    let (client, socket) = try await openClient()
    defer { client.stop() }
    let recorder = Recorder()
    let feed = feed(recorder)
    feed.use(client)
    await settle()
    await subscribe(socket)
    socket.reply(workspaces(["/w/a"]))
    #expect(await until { recorder.delivering == [true] })

    feed.use(nil)
    #expect(recorder.delivering == [true, false])
    socket.reply(workspaces(["/w/late"]))
    await settle()
    try? await Task.sleep(nanoseconds: 100_000_000)
    #expect(recorder.paths == [["/w/a"]])
    #expect(recorder.delivering == [true, false])
  }

  @Test func refreshGetsNewViewsAndCoalescesRequestsWhileKeepingFollowedDetails() async throws {
    let (client, socket) = try await openClient()
    defer { client.stop() }
    let recorder = Recorder()
    let feed = feed(recorder)
    feed.use(client)
    feed.follow(["/w/a"])
    await settle()
    await subscribe(socket)
    socket.answer("workspace.subscribe", .object(["subscription": .string("d1")]))
    socket.reply(workspaces(["/w/old"]))
    #expect(await until { recorder.paths.last == ["/w/old"] })

    feed.refresh()
    feed.refresh()
    feed.refresh()
    await settle()
    #expect(socket.sent.filter { $0["method"] == .string("workspaces.subscribe") }.count == 2)
    socket.reply(workspaces(["/w/stale"]))
    await settle()
    #expect(recorder.paths.last == ["/w/old"])
    await subscribe(socket, workspaces: "s3", machine: "s4")
    socket.answer("workspace.subscribe", .object(["subscription": .string("d2")]))
    socket.reply(workspaces(["/w/first-refresh"], subscription: "s3"))
    #expect(await until { socket.sent.filter { $0["method"] == .string("workspaces.subscribe") }.count == 3 })
    await subscribe(socket, workspaces: "s5", machine: "s6")
    socket.answer("workspace.subscribe", .object(["subscription": .string("d3")]))
    socket.reply(workspaces(["/w/a"], subscription: "s5"))
    #expect(await until { recorder.paths.last == ["/w/a"] })
    socket.reply([
      "event": .string("workspace"), "subscription": .string("d3"), "seq": .number(0),
      "environment": .object([
        "path": .string("/w/a"), "live": .bool(true), "warnings": .array([]),
        "logs": .object(["dir": .string("/logs"), "errorsSinceMarker": .number(9)]),
      ]),
    ])
    #expect(await until { recorder.payloads.last?.environments.first?.logs?.errorsSinceMarker == 9 })
    await settle()
    #expect(socket.sent.filter { $0["method"] == .string("workspaces.subscribe") }.count == 3)
    #expect(recorder.delivering == [true])
  }

  @Test func usingTheSameClientAgainDoesNotSubscribeTwice() async throws {
    let (client, socket) = try await openClient()
    defer { client.stop() }
    let feed = feed(Recorder())
    feed.use(client)
    feed.use(client)
    await settle()
    #expect(socket.sent.filter { $0["method"] == .string("workspaces.subscribe") }.count == 1)
  }
}
