import Foundation

/// One `stim test` run recorded in a workspace's state.
public struct TestRun: Decodable, Identifiable, Hashable, Sendable {
  public enum Status: Hashable, Sendable, Decodable {
    case running
    case passed
    case failed
    case cancelled
    case other(String)

    public init(from decoder: Decoder) throws {
      let raw = try decoder.singleValueContainer().decode(String.self)
      switch raw {
      case "running": self = .running
      case "passed": self = .passed
      case "failed": self = .failed
      case "cancelled": self = .cancelled
      default: self = .other(raw)
      }
    }

    public var rawValue: String {
      switch self {
      case .running: "running"
      case .passed: "passed"
      case .failed: "failed"
      case .cancelled: "cancelled"
      case .other(let value): value
      }
    }
  }

  public enum Placement: Hashable, Sendable, Decodable {
    case local
    case remote
    case other(String)

    public init(from decoder: Decoder) throws {
      let raw = try decoder.singleValueContainer().decode(String.self)
      switch raw {
      case "local": self = .local
      case "remote": self = .remote
      default: self = .other(raw)
      }
    }

    public var rawValue: String {
      switch self {
      case .local: "local"
      case .remote: "remote"
      case .other(let value): value
      }
    }
  }

  public var id: String
  public var kind: String?
  public var runner: String?
  public var command: String
  public var status: Status
  public var placement: Placement
  public var machine: String?
  public var startedAt: String
  public var finishedAt: String?
  public var durationMs: Double?
  public var exitCode: Int?
  public var errorTail: String?

  public init(
    id: String,
    kind: String? = nil,
    runner: String? = nil,
    command: String,
    status: Status,
    placement: Placement = .local,
    machine: String? = nil,
    startedAt: String,
    finishedAt: String? = nil,
    durationMs: Double? = nil,
    exitCode: Int? = nil,
    errorTail: String? = nil
  ) {
    self.id = id
    self.kind = kind
    self.runner = runner
    self.command = command
    self.status = status
    self.placement = placement
    self.machine = machine
    self.startedAt = startedAt
    self.finishedAt = finishedAt
    self.durationMs = durationMs
    self.exitCode = exitCode
    self.errorTail = errorTail
  }

  public var isRunning: Bool { status == .running }

  public var startedDate: Date? { parseTimestamp(startedAt) }

  public var finishedDate: Date? { finishedAt.flatMap(parseTimestamp) }

  public var remoteMachineName: String? {
    guard let raw = Self.trimmed(machine) else { return nil }
    return machineName(raw)
  }

  /// Friendly label combining test kind and runner, such as "Rust \u{00B7} nextest" or "JS \u{00B7} vitest".
  public var title: String {
    let kindLabel = Self.formattedKind(kind)
    let runnerLabel = Self.trimmed(runner)
    if let kindLabel, let runnerLabel {
      if kindLabel.caseInsensitiveCompare(runnerLabel) == .orderedSame { return kindLabel }
      return "\(kindLabel) \u{00B7} \(runnerLabel)"
    }
    return kindLabel ?? runnerLabel ?? "Tests"
  }

  public var placementLabel: String {
    switch placement {
    case .local:
      return "Local"
    case .remote:
      if let remoteMachineName { return "on \(remoteMachineName)" }
      return "Remote"
    case .other(let raw):
      if let remoteMachineName { return "on \(remoteMachineName)" }
      guard let cleaned = Self.trimmed(raw) else { return "Remote" }
      return Self.capitalizedFirst(cleaned)
    }
  }

  public var trimmedCommand: String? { Self.trimmed(command) }

  /// Command and placement joined for compact subtitles.
  public var subtitle: String {
    [trimmedCommand, placementLabel].compactMap { $0 }.joined(separator: " \u{00B7} ")
  }

  public var statusLabel: String {
    switch status {
    case .running: "Running"
    case .passed: "Passed"
    case .failed: "Failed"
    case .cancelled: "Cancelled"
    case .other(let raw): Self.trimmed(raw).map(Self.capitalizedFirst) ?? "Unknown"
    }
  }

  public var tone: Tone {
    switch status {
    case .running: .brand
    case .passed: .success
    case .failed: .error
    case .cancelled: .warning
    case .other: .tertiary
    }
  }

  public var exitCodeLabel: String? {
    guard let exitCode, exitCode != 0 else { return nil }
    return "exit \(exitCode)"
  }

  public var trimmedErrorTail: String? {
    guard status == .failed, let tail = Self.trimmed(errorTail) else { return nil }
    return tail
  }

  public func elapsedMs(at now: Date) -> Double? {
    if isRunning {
      return startedDate.map { max(0, now.timeIntervalSince($0) * 1000) }
    }
    if let durationMs { return max(0, durationMs) }
    if let startedDate, let finishedDate {
      return max(0, finishedDate.timeIntervalSince(startedDate) * 1000)
    }
    return nil
  }

  public func durationLabel(at now: Date) -> String? {
    guard let ms = elapsedMs(at: now) else { return nil }
    if isRunning { return Format.clock(ms: ms) }
    if ms < 1000 { return "\(Format.int(ms.rounded()))ms" }
    if ms < 10_000 { return "\(Format.tenths(ms / 1000))s" }
    if ms < 60_000 { return "\(Format.int((ms / 1000).rounded()))s" }
    return Format.elapsed(ms: ms)
  }

  public func ageLabel(at now: Date) -> String? {
    guard !isRunning, let date = finishedDate ?? startedDate else { return nil }
    return Format.age(max(0, now.timeIntervalSince(date)))
  }

  public func accessibilitySummary(at now: Date) -> String {
    var parts = [title, statusLabel]
    if let exitCodeLabel { parts.append(exitCodeLabel) }
    if let duration = durationLabel(at: now) { parts.append(duration) }
    parts.append(placementLabel)
    if let trimmedCommand { parts.append(trimmedCommand) }
    return parts.joined(separator: ", ")
  }

  private static func trimmed(_ value: String?) -> String? {
    guard let value else { return nil }
    let cleaned = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return cleaned.isEmpty ? nil : cleaned
  }

  private static func capitalizedFirst(_ value: String) -> String {
    value.prefix(1).uppercased() + value.dropFirst()
  }

  private static func formattedKind(_ kind: String?) -> String? {
    guard let cleaned = trimmed(kind) else { return nil }
    switch cleaned.lowercased() {
    case "rust": return "Rust"
    case "js": return "JS"
    case "ios": return "iOS"
    case "android": return "Android"
    case "macos": return "macOS"
    default: return capitalizedFirst(cleaned)
    }
  }
}

/// Compact summary of a workspace's test runs for sidebar rows and badges: latest running test, else latest failed test.
public struct TestRunSummary: Equatable, Sendable {
  public var run: TestRun
  public var runningCount: Int
  public var text: String
  public var label: String
  public var tone: Tone

  public static func summarize(_ runs: [TestRun]?) -> TestRunSummary? {
    guard let runs, !runs.isEmpty else { return nil }
    let running = runs.filter(\.isRunning)
    if let first = running.first {
      let extra = running.count > 1 ? " +\(running.count - 1)" : ""
      let text = "\(first.title) running\(extra)"
      let wherePart = first.placement == .remote ? " \(first.placementLabel)" : ""
      let label = "\(first.title) running\(wherePart)\(extra)"
      return TestRunSummary(run: first, runningCount: running.count, text: text, label: label, tone: .brand)
    }
    if let latest = runs.first, latest.status == .failed {
      let text = "\(latest.title) failed"
      let codePart = latest.exitCodeLabel.map { " (\($0))" } ?? ""
      return TestRunSummary(
        run: latest, runningCount: 0, text: text, label: "\(text)\(codePart)", tone: .error)
    }
    return nil
  }
}

extension Workspace {
  public var testSummary: TestRunSummary? {
    TestRunSummary.summarize(tests)
  }
}
