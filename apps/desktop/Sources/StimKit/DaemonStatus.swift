import Foundation

/// The `daemon` block of `stim status --json` and of stim-server's machine view: the home's stim-daemon, the
/// pressure level its last tick measured, and the actions it took last.
public struct DaemonStatus: Decodable, Equatable, Sendable {
  public struct Running: Decodable, Equatable, Sendable {
    public var pid: Int
    public var since: String
  }

  public struct Pressure: Decodable, Equatable, Sendable {
    /// `normal`, `high` or `critical`.
    public var level: String
    public var disk: String?
    public var memory: String?
    public var reasons: [String]

    public init(level: String, disk: String? = nil, memory: String? = nil, reasons: [String] = []) {
      self.level = level
      self.disk = disk
      self.memory = memory
      self.reasons = reasons
    }
  }

  public struct CandidateCoverage: Decodable, Equatable, Sendable {
    public var state: String
    public var count: Int?
    public var knownBytes: Double?
    public var unknownSizeCount: Int?
    public var oldestMarkedAt: String?

    public var oldestDate: Date? { oldestMarkedAt.flatMap(parseTimestamp) }

    public var knownSubtotal: Double? {
      guard let count, let unknownSizeCount, count > unknownSizeCount else { return nil }
      return knownBytes
    }
  }

  public struct CandidateInventory: Decodable, Equatable, Sendable {
    public var readState: String
    public var outputs: CandidateCoverage
    public var dependencies: CandidateCoverage
    public var worktrees: CandidateCoverage
  }

  public struct GcMarks: Decodable, Equatable, Sendable {
    public var candidates: CandidateInventory?
  }

  public struct DiskPacerVolume: Decodable, Equatable, Sendable {
    public struct Predictive: Decodable, Equatable, Sendable {
      public var since: Double
      public var targetFreeMb: Double
      public var lastAttemptAt: Double
      public var checkedAt: Double
      public var freeMb: Double
    }

    public var device: Int
    public var volume: String
    public var observedAt: Double
    public var freeMb: Double
    public var highMb: Double?
    public var criticalMb: Double?
    public var fillMbPerSecond: Double?
    public var firstFreeMs: Double?
    public var predictive: Predictive?
  }

  /// One action of the pressure ladder, the idle or dormant stage, or the reclaim for a waiting boot.
  public struct Action: Decodable, Equatable, Sendable, Identifiable {
    public var rung: Int
    public var kind: String
    public var target: String
    public var workspace: String?
    /// `done`, `failed` or `would` (report mode).
    public var outcome: String
    public var bytes: Int64
    public var detail: String
    public var restore: String?
    public var at: String

    public var id: String { "\(at) \(kind) \(target)" }
    public var date: Date? { parseTimestamp(at) }

    /// The action in words, such as `Idle stage of app`. Folders inside a workspace are named by their project.
    public var title: String { title { URL(fileURLWithPath: $0).lastPathComponent } }

    /// `title`, with `naming` giving the name of the workspace at a path.
    public func title(naming: (String) -> String) -> String {
      let name = URL(fileURLWithPath: target).lastPathComponent
      let project = naming(workspace ?? target)
      let what: String
      switch kind {
      case "idle-stage": what = "Idle stage of \(project)"
      case "dormant-stage": what = "Dormant stage of \(project)"
      case "delete-build-outputs": what = "Deleted build outputs of \(project)"
      case "delete-parked-device": what = "Deleted a parked device"
      case "trim-cache": what = "Trimmed \(name)"
      case "empty-cache": what = "Emptied \(name)"
      case "delete-dependencies": what = workspace == nil ? "Deleted \(name)" : "Deleted \(name) of \(project)"
      case "stop-gradle-daemons": what = "Stopped idle Gradle daemons"
      case "delete-gradle-version": what = "Deleted Gradle \(name)"
      case "delete-temp-leftovers": what = "Deleted TMPDIR leftovers"
      case "delete-trash": what = "Emptied the worktree trash"
      case "clean-tool-cache": what = "Cleaned the \(target)"
      case "delete-runtime": what = "Deleted the unused simulator runtime \(target)"
      case "reclaim-device": what = "Shut down a device for a waiting run"
      default: what = "\(kind.replacingOccurrences(of: "-", with: " ")) \(name)"
      }
      switch outcome {
      case "would": return "Would: \(what)"
      case "failed": return "Failed: \(what)"
      default: return what
      }
    }
  }

  /// `on`, `report` or `off`.
  public var mode: String
  public var running: Running?
  public var lastTickAt: String?
  public var pressure: Pressure?
  public var recent: [Action]?
  public var gcMarks: GcMarks?
  public var diskPacer: [DiskPacerVolume]?

  public init(
    mode: String, running: Running? = nil, lastTickAt: String? = nil, pressure: Pressure? = nil,
    recent: [Action]? = nil, gcMarks: GcMarks? = nil, diskPacer: [DiskPacerVolume]? = nil
  ) {
    self.mode = mode
    self.running = running
    self.lastTickAt = lastTickAt
    self.pressure = pressure
    self.recent = recent
    self.gcMarks = gcMarks
    self.diskPacer = diskPacer
  }

  private enum CodingKeys: String, CodingKey {
    case mode, running, lastTickAt, pressure, recent, gcMarks, diskPacer
  }

  public init(from decoder: Decoder) throws {
    let fields = try decoder.container(keyedBy: CodingKeys.self)
    mode = try fields.decode(String.self, forKey: .mode)
    running = try fields.decodeIfPresent(Running.self, forKey: .running)
    lastTickAt = try fields.decodeIfPresent(String.self, forKey: .lastTickAt)
    pressure = try fields.decodeIfPresent(Pressure.self, forKey: .pressure)
    recent = try fields.decodeIfPresent([Action].self, forKey: .recent)
    gcMarks = try? fields.decodeIfPresent(GcMarks.self, forKey: .gcMarks)
    diskPacer = try? fields.decodeIfPresent([DiskPacerVolume].self, forKey: .diskPacer)
  }

  public func diskPacerVolume(for disk: DiskVolume) -> DiskPacerVolume? {
    guard let diskPacer else { return nil }
    if let device = disk.device, let match = diskPacer.first(where: { $0.device == device }) {
      return match
    }
    let startup = ["/", "/System/Volumes/Data"]
    let matches = diskPacer.filter { entry in
      if startup.contains(disk.id) { return startup.contains(entry.volume) }
      return disk.device == nil && entry.volume == disk.id
    }
    return matches.count == 1 ? matches.first : nil
  }

  /// The level of the last tick, `normal` until a daemon with the pressure ladder ticked.
  public var level: String { pressure?.level ?? "normal" }

  /// Whether the last tick measured high or critical pressure.
  public var isRaised: Bool { level == "high" || level == "critical" }

  /// Whether a raised level needs a person: it is critical, or no daemon acts on it.
  public var asksAboutPressure: Bool { isRaised && (level == "critical" || mode != "on" || running == nil) }

  /// The newest actions first, at most `limit`.
  public func lastActions(_ limit: Int = 5) -> [Action] { Array((recent ?? []).reversed().prefix(limit)) }

  /// `Disk pressure high: 14.2 GB free on /, below the 40 GB target`.
  public var headline: String {
    let reasons = pressure?.reasons ?? []
    let what = pressure?.disk == level ? "Disk pressure" : pressure?.memory == level ? "Memory pressure" : "Pressure"
    return "\(what) \(level)" + (reasons.isEmpty ? "" : ": \(reasons.joined(separator: "; "))")
  }
}
