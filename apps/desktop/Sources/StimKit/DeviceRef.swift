import Foundation

public enum DeviceRef: Hashable, Identifiable, Sendable {
  case ios(slot: String, IosDevice)
  case android(slot: String, AndroidDevice)
  case remote(RemoteDevice)
  case web(WebBrowser)
  case macos(MacosApp)
  case windows(DesktopApp)
  case linux(DesktopApp)

  public static let defaultSlot = "default"
  /// The slot `stim stop --slot web` names to close only the workspace's Chrome.
  public static let webSlot = "web"

  public var id: String {
    switch self {
    case .ios(let slot, let d):
      return d.host.map { "ios:\(slot):hosted:\($0.session)" } ?? (d.udid.isEmpty ? "ios:host:\(slot)" : "ios:\(d.udid)")
    case .android(let slot, let d) where isApkSim:
      return "android:\(slot):\(d.serial ?? d.name)"
    case .android(let slot, let d) where d.physical: return "android:\(slot):physical:\(d.serial ?? d.name)"
    case .android(let slot, let d):
      return d.host.map { "android:\(slot):hosted:\($0.session)" } ?? "android:\(slot):\(d.name)"
    case .remote(let d): return "remote:\(d.sessionId)"
    case .web(let d): return "web:\(d.profile)"
    case .macos(let d): return "macos:\(d.host.map { "hosted:\($0.session)" } ?? "local")"
    case .windows(let d): return "windows:\(d.host.map { "hosted:\($0.session)" } ?? "local")"
    case .linux(let d): return "linux:\(d.host.map { "hosted:\($0.session)" } ?? "local")"
    }
  }

  // Xcode 26.3 Swift 6 -O SIL optimizer hits an ownership assertion when inlining DeviceRef switches over HostedIos.
  @inline(never)
  public var hostedIos: HostedIos? {
    if case .ios(_, let d) = self { return d.host }
    return nil
  }

  // Xcode 26.3 Swift 6 -O SIL optimizer hits an ownership assertion when inlining DeviceRef switches over HostedIos.
  @inline(never)
  public var hostedMachine: String? {
    switch self {
    case .ios(_, let d): return d.host?.machine
    case .android(_, let d): return d.host?.machine
    case .remote, .web: return nil
    case .macos(let d): return d.host?.machine
    case .windows(let d): return d.host?.machine
    case .linux(let d): return d.host?.machine
    }
  }

  public var placement: DevicePlacementLabel? {
    if case .remote(let device) = self {
      if device.backend == "eas" { return DevicePlacementLabel(machine: "EAS", reason: nil) }
      if device.backend == "devicerouter" { return DevicePlacementLabel(machine: "DeviceRouter", reason: nil) }
    }
    guard let machine = hostedMachine else { return nil }
    let reason: String?
    let selected: String?
    switch self {
    case .ios(_, let device):
      reason = device.host?.reason ?? device.devicePlacement?.reason
      selected = device.host?.selected
    case .android(_, let device):
      reason = device.host?.reason ?? device.devicePlacement?.reason
      selected = device.host?.selected
    case .remote, .web: return nil
    case .macos, .windows, .linux:
      reason = nil
      selected = nil
    }
    return DevicePlacementLabel(
      machine: machineName(machine), reason: reason.map { selected == "auto" ? "auto: " + $0 : $0 })
  }

  public var apkSimPid: Int? {
    guard case .android(_, let d) = self, isApkSim else { return nil }
    return d.apkSimPid
  }

  public var isApkSim: Bool {
    guard case .android(_, let d) = self else { return false }
    return d.owned && d.serial?.hasPrefix("apksim:") == true
  }

  public var localEmulatorSerial: String? {
    if isApkSim { return nil }
    guard case .android(_, let d) = self, d.host == nil, let serial = d.serial, !serial.isEmpty else { return nil }
    return serial
  }

  public var localSimulatorUDID: String? {
    guard case .ios(_, let d) = self, d.host == nil, !d.physical, !d.udid.isEmpty else { return nil }
    return d.udid
  }

  public var slot: String {
    switch self {
    case .ios(let s, _), .android(let s, _): return s
    case .remote, .web, .macos, .windows, .linux: return DeviceRef.defaultSlot
    }
  }

  public var platform: String {
    switch self {
    case .ios: return "ios"
    case .android: return "android"
    case .remote(let d): return d.platform ?? ""
    case .web: return "web"
    case .macos: return "macos"
    case .windows: return "windows"
    case .linux: return "linux"
    }
  }

  public var state: String {
    switch self {
    case .ios(_, let d): return d.state
    case .android(_, let d): return d.state
    case .remote(let d): return d.state
    case .web(let d): return d.running ? "running" : "closed"
    case .macos(let d): return d.host != nil && d.state == "running" ? "ready" : d.state
    case .windows(let d): return d.host != nil && d.state == "running" ? "ready" : d.state
    case .linux(let d): return d.host != nil && d.state == "running" ? "ready" : d.state
    }
  }

  public var activity: DeviceActivity? {
    switch self {
    case .ios(_, let d): return d.activity
    case .android(_, let d): return d.activity
    case .web(let d): return d.activity
    case .remote, .macos, .windows, .linux: return nil
    }
  }

  public var app: AppProcess? {
    switch self {
    case .ios(_, let d): return d.app
    case .android(_, let d): return d.app
    case .remote, .web, .macos, .windows, .linux: return nil
    }
  }

  /// A phone or tablet Stim uses and never owns: one from `physicalDevices`, or an Android record `stim status` marks
  /// physical.
  public var isPhysical: Bool {
    switch self {
    case .ios(_, let d): return d.physical
    case .android(_, let d): return d.physical
    case .remote, .web, .macos, .windows, .linux: return false
    }
  }

  /// When the workspace's lease on a physical device ends.
  public var leaseExpiresAt: Date? {
    let text: String?
    switch self {
    case .ios(_, let d): text = d.leaseExpiresAt
    case .android(_, let d): text = d.leaseExpiresAt
    case .remote, .web, .macos, .windows, .linux: text = nil
    }
    return text.flatMap { try? Date($0, strategy: .iso8601.year().month().day().time(includingFractionalSeconds: true)) }
  }

  /// The device is up and `stim status` saw no process of the workspace's app on it.
  public var appStopped: Bool { isRunning && app?.state == "stopped" }

  /// The Stim-owned Chrome runs and its page's latest load failed.
  public var pageFailed: Bool {
    if case .web(let d) = self { return d.pageFailed }
    return false
  }

  /// The key `ScreenActivity` records screen changes under: the simulator UDID, the emulator serial, or the page's
  /// DevTools target.
  public var activityKey: String? {
    switch self {
    case .ios(_, let d): return d.host == nil && !d.udid.isEmpty ? d.udid : nil
    case .android: return localEmulatorSerial
    case .web(let d): return d.targetId
    case .macos(let d): return d.launchId
    case .remote, .windows, .linux: return nil
    }
  }

  /// `Booted` comes from simctl; `detected` is Stim's Android runtime state for an AVD adb can see.
  /// A recorded remote session counts as running: `stim status` does not ask the backend.
  public var isRunning: Bool {
    switch self {
    case .ios(_, let d): return d.host != nil ? d.state == "ready" : d.physical ? d.state == "connected" : d.state == "Booted"
    case .android(_, let d):
      if isApkSim { return d.state == "running" }
      return d.host != nil ? d.state == "ready" : d.state == "detected" || (d.physical && d.state == "connected")
    case .remote: return true
    case .web(let d): return d.running
    case .macos(let d): return d.state == "running"
    case .windows(let d): return d.state == "running"
    case .linux(let d): return d.state == "running"
    }
  }

  /// The model and runtime from an owned simulator name, `stim-<label> (<model> <runtime>)`. A name collision makes
  /// Stim append a disambiguating suffix after the closing paren, so the match stops at the paren that closes the
  /// one it opened rather than at the name's own end. Only tried on an owned name: Apple's own simulator names carry
  /// parens too ("iPhone SE (3rd generation)", "iPad Pro 11-inch (M4)"), which are not this format at all.
  public var model: String {
    switch self {
    case .ios(_, let d):
      if let device = d.host?.device { return "\(device.name) \(device.runtime)" }
      if d.host != nil, d.name == IosDevice.unnamed { return "iOS Simulator" }
      return d.owned ? (DeviceRef.parenthesizedModel(in: d.name) ?? d.name) : d.name
    case .android(_, let d):
      return d.host?.device?.name ?? d.name
    case .remote(let d):
      return d.platform == "android" ? "Android" : "iOS"
    case .web:
      return "Chrome"
    case .macos:
      return "macOS app"
    case .windows: return "Windows app"
    case .linux: return "Linux app"
    }
  }

  private static func parenthesizedModel(in name: String) -> String? {
    guard let open = name.firstIndex(of: "(") else { return nil }
    var depth = 0
    var index = open
    while index < name.endIndex {
      if name[index] == "(" {
        depth += 1
      } else if name[index] == ")" {
        depth -= 1
        if depth == 0 { return String(name[name.index(after: open)..<index]) }
      }
      index = name.index(after: index)
    }
    return nil
  }

  /// A readable form of an `avdmanager` hardware profile id ("pixel_fold" -> "Pixel Fold"). Does not special-case an
  /// abbreviation such as "xl", so "pixel_9_pro_xl" reads "Pixel 9 Pro Xl" rather than Google's own "Pixel 9 Pro XL".
  private static func readableDeviceProfile(_ profile: String) -> String {
    guard profile.contains("_") else { return profile }
    return profile.split(separator: "_").map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
  }

  /// Desktop's name for the device: a named slot keeps its name, and the default slot takes the device's own name.
  public var label: String {
    guard slot == DeviceRef.defaultSlot else { return slot }
    switch self {
    case .ios: return iosModel.name
    case .android(_, let d):
      if let name = d.host?.device?.name { return name }
      guard d.owned, !isApkSim else { return d.name }
      return d.deviceProfile.map(DeviceRef.readableDeviceProfile) ?? "Android emulator"
    case .remote(let d):
      return "\(d.backend == "devicerouter" ? "DeviceRouter" : d.backend.uppercased()) \(model)"
    case .web: return "Web"
    case .macos(let d): return d.name
    case .windows(let d): return d.displayName ?? d.product
    case .linux(let d): return d.displayName ?? d.product
    }
  }

  /// `label`, followed by whatever tells it apart from another device in `devices` that shares it: the runtime when
  /// every device sharing the label is an iOS simulator (a model can recur across workspaces on a different iOS
  /// version), otherwise the platform.
  public func label(among devices: [DeviceRef]) -> String {
    let own = label
    let others = devices.filter { $0.id != id && $0.label == own }
    guard !others.isEmpty else { return own }
    if case .ios = self, let runtime = iosModel.runtime,
      others.allSatisfy({ if case .ios = $0 { return true } else { return false } })
    {
      return "\(own) \u{00B7} \(runtime)"
    }
    switch self {
    case .ios: return "\(own) \u{00B7} iOS"
    case .android: return "\(own) \u{00B7} Android"
    case .remote: return "\(own) \u{00B7} remote"
    case .web: return "\(own) \u{00B7} Chrome"
    case .macos: return "\(own) \u{00B7} macOS"
    case .windows: return "\(own) \u{00B7} Windows"
    case .linux: return "\(own) \u{00B7} Linux"
    }
  }

  /// What `label` leaves out: the model for a named slot, the runtime for a default-slot simulator, the AVD name for
  /// a default-slot owned emulator.
  public var detail: String? {
    if slot != DeviceRef.defaultSlot { return physicalModel ?? model }
    switch self {
    case .ios(_, let d) where d.physical: return d.model == d.name ? nil : d.model
    case .android(_, let d) where d.physical: return d.model == d.name ? nil : d.model
    case .ios: return iosModel.runtime.map { "iOS \($0)" }
    case .android(_, let d):
      if isApkSim { return nil }
      if let api = d.host?.device?.api { return "API \(api)" }
      return d.owned ? d.name : nil
    case .web(let d): return DeviceRef.shortURL(d.currentURL)
    case .remote: return nil
    case .macos: return "macOS app"
    case .windows: return "Windows app"
    case .linux: return "Linux app"
    }
  }

  private var physicalModel: String? {
    switch self {
    case .ios(_, let d) where d.physical: return DeviceRef.nameAndModel(d.name, d.model)
    case .android(_, let d) where d.physical: return DeviceRef.nameAndModel(d.name, d.model)
    default: return nil
    }
  }

  private static func nameAndModel(_ name: String, _ model: String?) -> String {
    guard let model, model != name else { return name }
    return "\(name) \u{00B7} \(model)"
  }

  /// A page URL without its scheme and trailing slash, as a browser's address bar shows it.
  static func shortURL(_ url: String) -> String {
    var short = url
    for scheme in ["https://", "http://"] where short.hasPrefix(scheme) { short.removeFirst(scheme.count) }
    if short.hasSuffix("/") { short.removeLast() }
    return short
  }

  /// Only splits off a trailing numeric runtime from a name Stim itself formatted as `<model> <runtime>` inside
  /// parens -- an unowned simulator can be legitimately named e.g. "iPhone 16", which is not `<model> <runtime>`.
  private var iosModel: (name: String, runtime: String?) {
    if let device = hostedIos?.device { return (device.name, device.runtime.replacingOccurrences(of: "iOS ", with: "")) }
    guard case .ios(_, let d) = self, d.owned, let parsed = DeviceRef.parenthesizedModel(in: d.name) else {
      return (model, nil)
    }
    guard let space = parsed.lastIndex(of: " ") else { return (parsed, nil) }
    let runtime = parsed[parsed.index(after: space)...]
    guard runtime.first?.isNumber == true, runtime.allSatisfy({ $0.isNumber || $0 == "." }) else { return (parsed, nil) }
    return (String(parsed[..<space]), String(runtime))
  }

  /// The simulator model without its runtime, such as "iPhone 18 Pro"; `model` for any other device.
  public var modelName: String { iosModel.name }

  public var frameType: String {
    switch self {
    case .ios: return "ios.\(iosModel.name)"
    case .android(_, let d): return "android.\(d.deviceProfile ?? d.name)"
    case .web, .remote, .macos, .windows, .linux: return "other"
    }
  }

  public var formFactor: FormFactor {
    switch self {
    case .ios(_, let d):
      if d.name.contains("iPad") { return .tablet }
      if d.name.contains("Duo") { return .dual }
      return .phone
    case .web(let d):
      return d.viewport == "phone" ? .phone : .desktop
    case .macos, .windows, .linux:
      return .desktop
    case .android, .remote:
      return .phone
    }
  }
}

public enum FormFactor: Sendable {
  case phone
  case tablet
  case dual
  case desktop
}

public struct DevicePlacementLabel: Hashable, Sendable {
  public var machine: String
  public var reason: String?
}
