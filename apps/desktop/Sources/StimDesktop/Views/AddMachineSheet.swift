import AppKit
import StimKit
import SwiftUI

struct AddMachineSheet: View {
  @Bindable var model: AddMachineModel
  @Environment(\.dismiss) private var dismiss
  @Environment(\.timeZone) private var timeZone
  @State private var confirmsCancel = false

  private var wizard: SetupWizard { model.wizard }
  private var step: Int {
    switch model.page {
    case .tools: return 3
    case .test, .summary: return 4
    case .setup: return wizard.phase == .pick ? 0 : wizard.phase == .choose ? 1 : 2
    }
  }
  private var name: String { wizard.mac?.hostName ?? "the remote machine" }
  private var shell: String { model.os == .windows ? "PowerShell" : "Terminal" }
  private var allApproved: Bool {
    !wizard.capabilities.isEmpty && wizard.capabilities.allSatisfy { !model.known.needsApproval($0) }
  }
  private var setupComplete: Bool {
    wizard.phase == .approved && wizard.journal?.done == true
      && wizard.journal?.steps.contains { $0.state == .failed } == false
  }

  var body: some View {
    HStack(spacing: 0) {
      VStack(alignment: .leading, spacing: Space.sm) {
        Text("Add a Remote Machine").font(.stim(.headline)).padding(.bottom, Space.xl)
        ForEach(Array(["Pick a Machine", "What it does", "Set it up", "Tools", "Done"].enumerated()), id: \.offset) {
          index, title in
          let row = HStack(spacing: Space.md) {
            Image(systemName: index < step ? "checkmark.circle.fill" : index == step ? "circle.inset.filled" : "circle")
            Text(title).font(.stim(.callout, weight: index == step ? .semibold : .regular))
          }
          .foregroundStyle(index == step ? Palette.accent : index > step ? Palette.tertiary : Palette.secondary)
          .frame(height: 30)
          if index < step, model.canGoBack {
            Button {
              while step > index, model.canGoBack { model.goBack() }
            } label: {
              row.contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(title), done, go back")
          } else {
            row.accessibilityLabel(title + (index < step ? ", done" : index == step ? ", current step" : ", waiting"))
          }
        }
        Spacer()
      }
      .padding(Space.xl).frame(width: 170).background(Palette.sidebar)
      Divider()
      VStack(spacing: 0) {
        if model.isFixture {
          content.frame(maxHeight: .infinity, alignment: .topLeading)
        } else {
          ScrollView { content }
        }
        Divider()
        footer.padding(Space.xl)
      }
    }
    .frame(width: 740, height: 640)
    .font(.stim(.body)).foregroundStyle(Palette.text).tint(Palette.primary)
    .background(Palette.background)
    .task { await model.start() }
    .onDisappear { model.stop() }
    .onQuitRequested {
      model.stop()
      dismiss()
    }
    .confirmationDialog("Cancel Setup for \(name)?", isPresented: $confirmsCancel) {
      Button("Cancel Setup", role: .destructive) { Task { await model.send(.cancel) } }.disabled(model.cancelling)
      Button("Keep Setting Up", role: .cancel) {}
    } message: {
      Text(
        "Removes the entry added to remote.machines, restores remote.build only if this wizard changed it, and runs stim doctor --json --platform ios --fix to forget the pairing. That also asks other listed machines with no credential. Grants on the remote machine must be revoked there with the commands shown next."
      )
    }
    .interactiveDismissDisabled(wizard.phase != .pick && wizard.phase != .choose)
  }

  private var content: some View {
    VStack(alignment: .leading, spacing: Space.lg) {
      AddMachineIllustration(scene: scene)
      if step == 0 {
        pickContent
      } else if step == 1 {
        chooseContent
      } else if step == 2 {
        runningContent
      } else {
        AddMachineSteps(model: model)
      }
      if let error = model.error {
        Text(error).foregroundStyle(Palette.error).textSelection(.enabled)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(Space.xxl)
  }

  private var scene: AddMachineIllustration.Scene {
    switch model.page {
    case .tools: return .tools(androidOnly: model.buildsAndroidOnly)
    case .test, .summary: return .ready
    case .setup: break
    }
    switch wizard.phase {
    case .pick:
      if model.checkingTailscale { return .noMac }
      switch model.reachability {
      case .tailscaleMissing: return .tailnet(connected: false)
      case .tailscaleStopped: return model.tailscaleInstall == .cli ? .tailscaleUp : .tailscaleSwitch
      case .peerOffline, .ready: return model.macList == .empty ? .noMac : .tailnet(connected: true)
      }
    case .choose: return .capabilities(wizard.capabilities)
    default:
      if setupComplete { return .ready }
      return wizard.journal == nil && wizard.phase != .cancelled && wizard.failure(now: model.now) == nil ? .waiting : .command
    }
  }

  private var pickContent: some View {
    VStack(alignment: .leading, spacing: Space.lg) {
      Text("Choose a Machine on Your Tailnet").font(.stim(.title))
      if model.checkingTailscale {
        HStack(spacing: Space.sm) {
          ProgressView().controlSize(.small)
          Text("Checking Tailscale\u{2026}").foregroundStyle(Palette.secondary)
        }
        .accessibilityElement(children: .combine)
      } else {
        pickState
      }
    }
  }

  @ViewBuilder private var pickState: some View {
    VStack(alignment: .leading, spacing: Space.lg) {
      switch model.reachability {
      case .tailscaleMissing:
        checkLine("Tailscale is not installed on this Mac", ready: false)
        Text("Stim reaches your remote machine over Tailscale. Install it, sign in, and this step continues by itself.")
          .foregroundStyle(Palette.secondary).fixedSize(horizontal: false, vertical: true)
        Button("Download Tailscale", systemImage: "arrow.down.circle") {
          NSWorkspace.shared.open(URL(string: "https://tailscale.com/download/mac")!)
        }
        .buttonStyle(.stim(.primary, .regular))
      case .tailscaleStopped:
        checkLine("Tailscale is off on this Mac", ready: false)
        if model.tailscaleInstall == .cli {
          Text("Start Tailscale in Terminal. This step continues by itself once it is up.")
            .foregroundStyle(Palette.secondary)
          CopyableCommand(command: "tailscale up")
        } else {
          Text("Turn on Tailscale in its menu bar app. This step continues by itself once it is connected.")
            .foregroundStyle(Palette.secondary).fixedSize(horizontal: false, vertical: true)
        }
      case .peerOffline, .ready:
        checkLine("Tailscale runs on this Mac", ready: true)
        machineList
        if model.reachability == .peerOffline, let peer = model.selected {
          Text(
            peer.mac.os == .linux
              ? "Run sudo tailscale up on \(peer.mac.hostName) and sign in to the same tailnet."
              : "Open Tailscale on \(peer.mac.hostName) and sign in to the same tailnet."
          )
          .font(.stim(.footnote)).foregroundStyle(Palette.secondary).fixedSize(horizontal: false, vertical: true)
        } else if model.macList == .offlineOnly {
          Text("Turn on Tailscale on that machine to continue.")
            .font(.stim(.footnote)).foregroundStyle(Palette.secondary).fixedSize(horizontal: false, vertical: true)
        }
      }
    }
  }

  @ViewBuilder private var machineList: some View {
    if model.peers.isEmpty {
      Text("No Other Machine on Your Tailnet Yet").font(.stim(.headline))
      Text(
        "Install Tailscale on the Mac, Linux or Windows machine you want to use and sign in with the same account. A Linux or Windows machine takes Android builds only."
      )
      .foregroundStyle(Palette.secondary).fixedSize(horizontal: false, vertical: true)
      FlowLayout(spacing: Space.md) {
        Button("Download for Mac", systemImage: "arrow.down.circle") {
          NSWorkspace.shared.open(URL(string: "https://tailscale.com/download/mac")!)
        }
        .buttonStyle(.stim(.primary, .regular))
        .accessibilityLabel("Download Tailscale for Mac")
        Button("For Linux", systemImage: "terminal") {
          NSWorkspace.shared.open(URL(string: "https://tailscale.com/download/linux")!)
        }
        .buttonStyle(.stim(.secondary, .regular))
        .accessibilityLabel("Download Tailscale for Linux")
        Button("For Windows", systemImage: "pc") {
          NSWorkspace.shared.open(URL(string: "https://tailscale.com/download/windows")!)
        }
        .buttonStyle(.stim(.secondary, .regular))
        .accessibilityLabel("Download Tailscale for Windows")
      }
    } else {
      VStack(spacing: Space.xs) {
        ForEach(model.peers) { peer in
          if let added = model.added(peer) {
            addedRow(peer, added)
          } else {
            peerRow(peer)
          }
        }
      }
      .padding(Space.sm).background(Palette.surface, in: RoundedRectangle(cornerRadius: Radius.card))
      .overlay(RoundedRectangle(cornerRadius: Radius.card).strokeBorder(Palette.border))
      if let existing = model.existingPeer {
        VStack(alignment: .leading, spacing: Space.sm) {
          Text("\(existing.mac.hostName) is already added. Its state and settings are in Settings > Connections.")
            .foregroundStyle(Palette.secondary).fixedSize(horizontal: false, vertical: true)
          Button("Show in Connections") { dismiss() }.buttonStyle(.stim(.secondary, .regular))
        }
      }
      if model.macList == .empty {
        Text(
          "Every machine on your tailnet is already added. To add another, install Tailscale on it and sign in with the same account."
        )
        .font(.stim(.footnote)).foregroundStyle(Palette.secondary).fixedSize(horizontal: false, vertical: true)
      }
    }
  }

  private func peerRow(_ peer: Tailnet.Peer) -> some View {
    Button {
      model.choose(peer)
    } label: {
      HStack(spacing: Space.md) {
        Image(systemName: model.selectedId == peer.id ? "largecircle.fill.circle" : "circle")
          .foregroundStyle(model.selectedId == peer.id ? Palette.accent : Palette.tertiary)
        peerName(peer)
        Spacer()
        HStack(spacing: Space.xs) {
          Circle().fill(peer.online ? Palette.success : Palette.tertiary).frame(width: 7, height: 7)
          Text(peer.online ? "Reachable" : "Offline")
        }
        .font(.stim(.footnote)).foregroundStyle(Palette.secondary)
      }
      .padding(Space.md).contentShape(Rectangle())
    }
    .buttonStyle(.hoverRow(radius: Radius.control, selected: model.selectedId == peer.id))
    .disabled(!peer.online)
    .accessibilityLabel(
      "\(peer.mac.hostName)\(peer.mac.buildsAndroidOnly ? ", \(peer.mac.os.title), Android builds only" : ""), \(peer.online ? "reachable over Tailscale" : "offline")"
    )
  }

  private func addedRow(_ peer: Tailnet.Peer, _ added: AddedMachine) -> some View {
    Button {
      model.choose(peer)
    } label: {
      HStack(alignment: .top, spacing: Space.md) {
        Image(systemName: "checkmark.circle.fill").foregroundStyle(Palette.tertiary)
        VStack(alignment: .leading, spacing: Space.xxs) {
          peerName(peer)
          if let detail = added.detail {
            Text(detail).font(.stim(.footnote)).foregroundStyle(Palette.secondary)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        Spacer()
        HStack(spacing: Space.xs) {
          Pill(tone: .neutral, size: .small, outlined: true) { Text("Added") }
          if let status = added.status {
            Pill(status.title, tone: status.tone, size: .small)
          } else if model.checkingAdded {
            Pill("Checking\u{2026}", size: .small)
          }
        }
      }
      .padding(Space.md).contentShape(Rectangle())
    }
    .buttonStyle(.hoverRow(radius: Radius.control, selected: model.existingId == peer.id))
    .accessibilityLabel(
      "\(peer.mac.hostName), already added\(added.status.map { ", \($0.title)" } ?? "")\(added.detail.map { ". \($0)" } ?? "")"
    )
    .accessibilityHint("Shows that it is set up in Connections")
  }

  private func peerName(_ peer: Tailnet.Peer) -> some View {
    VStack(alignment: .leading, spacing: Space.xxs) {
      Text(peer.mac.hostName).font(.stim(.body, weight: .semibold))
      Text(peer.mac.dnsName).font(.stim(.caption, mono: true)).foregroundStyle(Palette.secondary)
      if peer.mac.buildsAndroidOnly {
        Text("\(peer.mac.os.title) \u{00B7} Android builds only").font(.stim(.caption)).foregroundStyle(Palette.secondary)
      }
    }
  }

  private var chooseContent: some View {
    VStack(alignment: .leading, spacing: Space.xl) {
      Text("What should \(name) do for this Mac?").font(.stim(.title))
      Text(
        model.buildsAndroidOnly
          ? "\(name) runs \(model.os.title), so it can build your Android apps. Simulators need a Mac."
          : "Choose what \(name) takes on: building your apps, running simulators, or both."
      )
      .foregroundStyle(Palette.secondary).fixedSize(horizontal: false, vertical: true)
      VStack(alignment: .leading, spacing: Space.xl) {
        if model.buildsAndroidOnly {
          capability(
            .build, title: "Builds",
            detail: "Android Debug builds run on \(name). iOS and macOS builds need a Mac, so they stay on this Mac.")
          capability(.deviceHost, title: "Hosted simulators", detail: "Not available: hosted simulators need a Mac.")
            .disabled(true)
        } else {
          capability(.build, title: "Builds", detail: "iOS, Android and macOS Debug builds run on \(name).")
          capability(
            .deviceHost, title: "Hosted simulators", detail: "iOS simulators run on \(name); you use them from this Mac.")
        }
      }
      let lines = previewLines(
        capabilities: wizard.capabilities, known: model.known, version: model.version, os: model.os)
      TerminalCard(
        lines: lines, mode: wizard.capabilities.isEmpty ? .live : .scripted(loop: false),
        width: nil, animates: !model.isFixture, height: 188, maxVisibleLines: 9
      )
      .id(TerminalLine.spokenSummary(lines))
      .padding(.top, Space.md)
      if wizard.capabilities.isEmpty {
        Text("Choose at least one.").font(.stim(.footnote)).foregroundStyle(Palette.secondary)
      } else if allApproved {
        Label("Already approved. Next checks the tools.", systemImage: "checkmark.circle.fill")
          .font(.stim(.footnote)).foregroundStyle(Palette.success)
      }
      if model.preparingSample {
        Label("Preparing the sample app to check existing approvals", systemImage: "hourglass").foregroundStyle(Palette.secondary)
      }
      if wizard.failure(now: model.now) == .noWorkspace {
        failureContent(.noWorkspace)
      }
    }
  }

  private func capability(_ capability: SetupCapability, title: String, detail: String) -> some View {
    VStack(alignment: .leading, spacing: Space.sm) {
      Toggle(
        title,
        isOn: Binding(get: { wizard.capabilities.contains(capability) }, set: { model.setCapability(capability, enabled: $0) })
      )
      .toggleStyle(.checkbox)
      .font(.stim(.body, weight: .semibold))
      Text(detail).font(.stim(.footnote)).foregroundStyle(Palette.secondary).padding(.leading, Space.xl)
    }
  }

  @ViewBuilder private var runningContent: some View {
    if setupComplete {
      successContent
    } else {
      VStack(alignment: .leading, spacing: Space.lg) {
        Text(wizard.phase == .cancelled ? "Setup cancelled" : "Set up \(name)").font(.stim(.title))
        if wizard.phase != .cancelled {
          Text(
            model.os == .macOS
              ? "Run this on \(name), then approve each request there (y) in Terminal. When Stim Desktop on \(name) runs its own stim-server rather than a stim service, you can instead paste it there in Settings > Connections > Using this machine > Add > Machine to Build or Run Simulators Here, and choose Allow."
              : "Run this on \(name), then approve each request there (y) in \(shell)."
          )
          .foregroundStyle(Palette.secondary).fixedSize(horizontal: false, vertical: true)
        }
        if wizard.phase == .cancelled {
          Text(statusText).foregroundStyle(Palette.secondary).fixedSize(horizontal: false, vertical: true)
          if !wizard.revokeIds.isEmpty {
            Text("On \(name), revoke these requests:").font(.stim(.headline))
            ForEach(wizard.revokeIds.sorted(), id: \.self) { CopyableCommand(command: "stim pairings revoke \($0)") }
          }
        } else {
          if wizard.journal == nil || wizard.failure(now: model.now) == .noAnswer || wizard.failure(now: model.now) == .expired {
            commandBox
          }
          if let journal = wizard.journal {
            setupLog(journal)
          }
          Text(statusText).foregroundStyle(wizard.phase == .approved ? Palette.success : Palette.secondary)
            .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
          if let failure = wizard.failure(now: model.now) {
            failureContent(failure)
          }
          if let ticket = wizard.ticket, wizard.journal == nil {
            Text(
              model.now >= ticket.expiresAt
                ? "This command expired."
                : "Command expires in \(max(0, Int(ticket.expiresAt.timeIntervalSince(model.now) / 60))) minutes (expires \(expiryTime(ticket.expiresAt)))."
            )
            .font(.stim(.caption)).foregroundStyle(Palette.tertiary)
          }
        }
      }
    }
  }

  private func setupLog(_ journal: SetupJournal) -> some View {
    TerminalCard(
      lines: journalLines(journal, clientName: model.known.clientName, os: model.os), mode: .live, width: nil,
      animates: !model.isFixture, height: 232, maxVisibleLines: 12)
  }

  private var successContent: some View {
    VStack(alignment: .leading, spacing: Space.lg) {
      Text("\(name) is ready").font(.stim(.title))
      VStack(alignment: .leading, spacing: Space.sm) {
        ForEach(SetupCapability.allCases.filter { wizard.capabilities.contains($0) }, id: \.self) { capability in
          Label(
            capability == .build ? "Builds approved for this Mac" : "Hosted simulators approved for this Mac",
            systemImage: "checkmark.circle.fill"
          )
          .foregroundStyle(Palette.success)
        }
        if wizard.capabilities.contains(.deviceHost) {
          permissionLine("Screen recording", id: "permissions.screenRecording", granted: wizard.host?.host?.screenRecording)
          permissionLine("Device control", id: "permissions.deviceControl", granted: wizard.host?.host?.accessibility)
        }
      }
      if let failure = wizard.failure(now: model.now), case .permissionSkipped = failure {
        failureContent(failure)
      }
      Text("Next checks the tools on \(name).").foregroundStyle(Palette.secondary)
    }
  }

  @ViewBuilder private func permissionLine(_ title: String, id: String, granted: Bool?) -> some View {
    let step = wizard.journal?.steps.first { $0.id == id }
    let ok = granted ?? (step?.state == .ok)
    Label(
      ok ? "\(title) permission granted" : "\(title) permission \(step?.state == .skipped ? "skipped" : "not granted")",
      systemImage: ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill"
    )
    .foregroundStyle(ok ? Palette.success : Palette.warning)
  }

  private var statusText: String {
    if wizard.phase == .cancelled {
      return "The wizard's settings have been removed. Approval on the remote machine stays until you revoke it there."
    }
    if wizard.phase == .approved {
      return wizard.journal?.done == false ? "Approved. Waiting for \(name) to finish setup\u{2026}" : "Approved."
    }
    if wizard.failure(now: model.now) == .noWorkspace {
      return "Preparing the sample app for setup requests. If preparation fails, retry from the test below."
    }
    if wizard.journal == nil {
      return model.serverNotReady
        ? "stim-server on \(name) is not ready. Waiting for it to start." : "Waiting for \(name) to start stim-server"
    }
    if wizard.journal?.waitsForConnection == true {
      return "\(name) approved this Mac. Stim is connecting to it\u{2026}"
    }
    if wizard.journal?.steps.contains(where: { $0.id.hasPrefix("permissions.") && $0.state == .running }) == true {
      return
        "Someone at \(name) clicks Allow in the macOS prompt on that Mac's screen, or enables Stim Host in System Settings > Privacy & Security."
    }
    return "Waiting on \(name). The terminal on that machine checks setup and records each result here."
  }

  @ViewBuilder private func failureContent(_ failure: SetupWizard.Failure) -> some View {
    switch failure {
    case .noAnswer:
      Text(
        "No answer yet. Check the terminal on \(name). Run the command there and check the port setup printed (Route: https port 7447)."
      )
      if let older = model.olderThanSetup {
        Text(
          "stim-server \(older) on \(name) speaks an older protocol and must be updated to \(setupTicketVariableVersion.description). If Stim Desktop runs it there, update Stim Desktop on \(name), then run the setup command again. For a stim service, the setup command updates it. Otherwise setup prints the exact update command there."
        )
      }
      HStack {
        Group {
          if model.isFixture {
            Text(model.manualPort.isEmpty ? "HTTPS port" : model.manualPort)
              .foregroundStyle(model.manualPort.isEmpty ? Palette.tertiary : Palette.text)
              .frame(maxWidth: .infinity, alignment: .leading)
          } else {
            TextField("HTTPS port", text: $model.manualPort).textFieldStyle(.plain)
          }
        }
        .padding(Space.sm).frame(width: 120)
        .background(Palette.surface, in: RoundedRectangle(cornerRadius: Radius.small))
        .overlay(RoundedRectangle(cornerRadius: Radius.small).strokeBorder(Palette.tertiary.opacity(0.4)))
        Button("Use Port") { Task { await model.useManualPort() } }.disabled(model.busy)
      }
    case .expired: Text("The ticket expired before approval, so Stim stopped asking. Generate a New command.")
    case .stepFailed(let step, let detail, let fix):
      Text([step, detail].compactMap { $0 }.joined(separator: ": ")).foregroundStyle(Palette.error)
      if let fix { CopyableCommand(command: fix) }
    case .serverTooOld(let fix):
      if let fix, wizardFixIsCommand(fix) {
        Text("This stim-server predates setup support. Run the update command on \(name).")
        CopyableCommand(command: fix)
      } else {
        Text("This stim-server on \(name) predates setup support. \(fix ?? "Update it there.")")
      }
    case .requestLapsed:
      Text("The request lapsed. Stim asks again with the same ticket, at most once every 30 seconds while it is valid.")
    case .grantedOther(_, let journalId, _):
      Text("Another request from this Mac was approved. Revoke it on \(name), then generate a New command.")
      CopyableCommand(command: "stim pairings revoke \(journalId)")
    case .funneled(let fix):
      Text("Setup refused because the route is public. On \(name), run:")
      CopyableCommand(command: fix)
    case .permissionSkipped(let feature):
      Text(feature + ". Enable Stim Host in System Settings > Privacy & Security on " + name + ". This updates by itself.")
      if let fix = wizard.journal?.steps.first(where: { $0.id.hasPrefix("permissions.") && $0.state != .ok })?.fix {
        Text(fix).textSelection(.enabled)
      }
    case .noWorkspace:
      if let sample = model.sample {
        if case .failed(_, let message, _) = sample.test.state {
          Text(message).foregroundStyle(Palette.error)
          Button("Retry Sample") { sample.prepare() }
        }
      }
    }
  }

  private var commandBox: some View {
    VStack(alignment: .leading, spacing: Space.sm) {
      HStack {
        Text("Run this in \(shell) on \(name)").font(.stim(.footnote, weight: .semibold))
        Spacer()
      }
      if let command = model.command {
        CopyableCommand(command: command)
      } else if let older = model.serverTooOldForSetup {
        Text(
          "stim-server \(older) on this Mac predates the setup command (\(setupTicketVariableVersion.description)). Update stim-server on this Mac, then reopen this window."
        )
        .font(.stim(.footnote)).foregroundStyle(Palette.secondary).fixedSize(horizontal: false, vertical: true)
      } else {
        Text("Resolving this Mac's stim-server version and tailnet node\u{2026}")
          .font(.stim(.caption, mono: true)).fixedSize(horizontal: false, vertical: true)
      }
      Text(
        model.os == .linux
          ? "Needs Node 22.12+, JDK 17 and the Android SDK there. sudo asks for your password: it lets your user serve the tailnet route and keeps the service running after you log out."
          : model.os == .windows
            ? "Run it in PowerShell; it needs no administrator rights. Needs Node 22.12+, JDK 17 and the Android SDK there. If the first node.exe on PATH is a version manager's shim, such as pnpm's, add --path-prepend \"C:\\Program Files\\nodejs\" or the real Node's folder."
            : "Needs Node 22.12+ there. Run it while signed in at that Mac: macOS shows permission prompts on its screen."
      )
      .font(.stim(.footnote)).foregroundStyle(Palette.secondary).fixedSize(horizontal: false, vertical: true)
    }
    .padding(Space.md).background(Palette.surface, in: RoundedRectangle(cornerRadius: Radius.control))
  }

  private var footer: some View {
    HStack(spacing: Space.md) {
      if showsBack {
        Button("Back") { model.goBack() }.buttonStyle(.stim()).disabled(!model.canGoBack)
      }
      if model.busy { ProgressView().controlSize(.small) }
      Spacer()
      if wizard.phase == .cancelled {
        if model.error != nil {
          Button("Retry Undo") { Task { await model.send(.cancel) } }
            .buttonStyle(.stim())
            .disabled(model.busy || model.cancelling)
        }
        forward("Close", disabled: model.busy || model.error != nil) {
          model.stop()
          dismiss()
        }
      } else {
        Button("Cancel") {
          if wizard.entriesWritten || wizard.journal != nil {
            confirmsCancel = true
          } else {
            model.stop()
            dismiss()
          }
        }
        .buttonStyle(.stim())
        .keyboardShortcut(.cancelAction)
        .disabled((model.busy && !model.preparingSample) || model.cancelling)
        if step == 3 {
          forward("Next", disabled: model.busy) { Task { await model.openSummary() } }
        } else if model.page == .test {
          forward("Back to Summary", disabled: model.sample?.running == true) { Task { await model.closeTest() } }
        } else if step == 4 {
          forward("Done", disabled: model.busy) {
            Task {
              await model.finish()
              if model.finished { dismiss() }
            }
          }
        } else if step == 0 {
          forward("Next", disabled: model.reachability != .ready || model.selfNode == nil || model.busy) {
            Task { await model.pick() }
          }
        } else if step == 1 {
          forward(
            "Next",
            disabled: wizard.capabilities.isEmpty || model.version == nil || model.selfNode == nil || model.busy
          ) { Task { await model.next() } }
        } else if wizard.phase == .approved {
          forward("Next", disabled: model.busy) { Task { await model.openTools() } }
        } else if wizard.failure(now: model.now) == .expired || isGrantedOther {
          forward("New Command", disabled: model.busy) { Task { await model.newCommand() } }
        }
      }
    }
  }

  private var showsBack: Bool { step > 0 && model.page != .test && wizard.phase != .cancelled }

  private func forward(_ title: String, disabled: Bool, action: @escaping () -> Void) -> some View {
    Button(title, action: action)
      .buttonStyle(.stim(.primary))
      .keyboardShortcut(.defaultAction)
      .disabled(disabled)
  }

  private func expiryTime(_ date: Date) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = timeZone
    formatter.dateFormat = "HH:mm"
    return formatter.string(from: date)
  }

  private var isGrantedOther: Bool {
    if case .grantedOther = wizard.failure(now: model.now) { return true }
    return false
  }

  private func checkLine(_ text: String, ready: Bool) -> some View {
    Label(text, systemImage: ready ? "checkmark.circle.fill" : "xmark.circle.fill")
      .foregroundStyle(ready ? Palette.success : Palette.warning)
  }
}
