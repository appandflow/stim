import StimKit
import SwiftUI

/// The workspace page's details, beside the devices: build, resources, Metro and logs, agents and the build cache.
struct Inspector: View {
  var environment: Task<[String: String], Never>
  var env: Workspace
  var stats: Fetched<ProjectStats>
  var machine: MachineUsage?
  var usage: UsageHistory?
  var history: OwnerHistory
  var reportsBundles: Bool
  var openLogs: (LogQuery) -> Void
  var openBuild: (BuildSheetSelection) -> Void
  var archive: ArchivedPage? = nil
  @Environment(\.workspaceAccess) private var access

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: Space.xxxl) {
        if let archive {
          ArchiveStatusSection(page: archive)
        }
        if archive != nil || env.runPlatforms.contains(where: { ["ios", "android", "macos", "windows", "linux"].contains($0) })
          || env.macos != nil || env.windows != nil || env.linux != nil
        {
          BuildSection(
            environment: environment, env: env, openLogs: openLogs, openBuild: openBuild, readOnly: archive != nil,
            totals: archive?.buildTotalsLine
          )
          .id(env.path)
        }

        if archive == nil {
          if access.isLocal || !env.usage(machine: nil).isEmpty {
            ResourcesSection(env: env, machine: machine, history: history, sampled: usage)
          }

          if env.devServer != false {
            MetroLogsSection(
              env: env, reportsBundles: reportsBundles,
              openLogs: {
                var query = LogQuery()
                query.sources = [.metro]
                openLogs(query)
              })
          }

        }
        VStack(alignment: .leading, spacing: Space.md) {
          HStack {
            SectionLabel(title: archive == nil ? "App logs" : "Logs")
            Spacer(minLength: Space.sm)
            if archive?.logsExpired != true {
              Button("Show Logs") {
                var query = LogQuery()
                if archive == nil { query.sources = [.client, .device] }
                openLogs(query)
              }
              .buttonStyle(.stim(.plain)).fixedSize()
              .disabled(!access.isLocal)
              .help(access.unavailableReason ?? "")
            }
          }
          if archive?.logsExpired == true {
            InlineEmpty("Logs expired")
          } else if archive == nil {
            Text("App runtime and device output").foregroundStyle(Palette.secondary)
          }
        }
        WorkspaceWorkSection(
          env: env, merged: archive?.merged, archive: archive,
          openActions: {
            var query = LogQuery()
            query.sources = [.agent]
            openLogs(query)
          })

        let project = archive == nil ? stats.value?.project.flatMap { $0.ios != nil || $0.android != nil ? $0 : nil } : nil
        if project != nil || stats.error != nil {
          VStack(alignment: .leading, spacing: Space.md) {
            SectionLabel(title: "Build cache \u{00B7} project")
            if let error = stats.error {
              Label("Could not load stats: \(error)", systemImage: "exclamationmark.triangle")
                .foregroundStyle(Palette.warning)
                .textSelection(.enabled)
            }
            if let project {
              ViewThatFits(in: .horizontal) {
                HStack(spacing: Space.md) { statCards(project) }.fixedSize(horizontal: false, vertical: true)
                VStack(spacing: Space.md) { statCards(project) }
              }
            }
          }
        }

        if !env.warnings.isEmpty {
          VStack(alignment: .leading, spacing: Space.md) {
            SectionLabel(title: "Warnings")
            ForEach(env.warnings, id: \.self) { warning in
              Label(abbreviatingHome(warning), systemImage: "exclamationmark.triangle.fill")
                .foregroundStyle(Palette.warning)
                .textSelection(.enabled)
            }
          }
        }
      }
      .font(.stim(.callout))
      .padding(Space.xl)
    }
  }

  @ViewBuilder private func statCards(_ project: ProjectStats.Scope) -> some View {
    if let ios = project.ios { statCard("iOS", ios) }
    if let android = project.android { statCard("Android", android) }
  }

  private func statCard(_ title: String, _ platform: ProjectStats.Platform) -> some View {
    BuildCacheStatCard(title: title, platform: platform)
  }
}

struct BuildCacheStatCard: View {
  var title: String
  var platform: ProjectStats.Platform
  var subtitle: String? = nil

  var body: some View {
    Card(radius: Radius.control, border: nil, clipsContent: false) {
      VStack(alignment: .leading, spacing: Space.sm) {
        Text(title).foregroundStyle(Palette.secondary)
        if let subtitle { Text(subtitle).font(.stim(.footnote)).foregroundStyle(Palette.tertiary) }
        Text("\(Format.int((platform.hitRate * 100).rounded()))%").font(.stim(.title))
        StimProgressBar(value: platform.hitRate)
        Text(countLabel(platform.hits, "hit")).foregroundStyle(Palette.secondary)
        Text(countLabel(platform.misses, "miss", plural: "misses")).foregroundStyle(Palette.secondary)
        if let cold = platform.lastColdBuildMs {
          Text("Last cold \(Format.elapsed(ms: cold))").foregroundStyle(Palette.secondary)
        }
        if let saved = platform.timeSavedMs, saved >= 1000 {
          Text("Saved \(Format.elapsed(ms: saved))").foregroundStyle(Palette.primary)
        }
      }
      .padding(Space.lg)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
  }
}

/// The workspace's CPU, memory and disk, their recent history, and every process that counts toward them.
struct ResourcesSection: View {
  var env: Workspace
  var machine: MachineUsage?
  var history: OwnerHistory
  var sampled: UsageHistory?
  var page: WorktreePage? = nil
  var samples: [String: UsageHistory] = [:]

  private var usage: WorkspaceUsage {
    if let page {
      return page.usage(
        machine: machine,
        sampled: samples.mapValues {
          WorkspaceUsage(cpuPercent: $0.latest.cpuPercent, memoryMb: $0.isFootprint ? Double($0.memoryBytes) / 1_048_576 : nil)
        })
    }
    return env.usage(machine: machine).filling(
      cpuPercent: sampled?.latest.cpuPercent,
      footprintMb: sampled.flatMap { $0.isFootprint ? Double($0.memoryBytes) / 1_048_576 : nil })
  }

  var body: some View {
    let usage = usage
    let rows = (page?.apps ?? [env]).flatMap { $0.processRows(machine: machine) }
    VStack(alignment: .leading, spacing: Space.md) {
      SectionLabel(title: "Resources")
      HStack(alignment: .top, spacing: Space.md) {
        chart(
          "speedometer", "CPU", usage.cpuPercent.map(formatPercent) ?? "\u{2014}",
          values: cpuHistory, minimumPeak: 100)
        chart(
          "memorychip", "Memory", usage.memoryMb.map(Format.memoryMb) ?? "\u{2014}",
          values: memoryHistory,
          minimumPeak: 1024)
      }
      if !rows.isEmpty {
        ProcessRowsTable(rows: rows)
      }
      if let page {
        if let disk = page.diskBreakdown { DiskCard(breakdown: disk, apps: page.apps) }
      } else if let disk = env.diskBreakdown {
        DiskCard(breakdown: disk)
      }
    }
  }

  private var cpuHistory: [Double] {
    if let page {
      return WorktreePage.summedHistory(
        page.apps.map { app in
          history.cpu(app.path).isEmpty ? samples[app.path]?.cpu ?? [] : history.cpu(app.path)
        })
    }
    return history.cpu(env.path).isEmpty ? sampled?.cpu ?? [] : history.cpu(env.path)
  }

  private var memoryHistory: [Double] {
    if let page {
      return WorktreePage.summedHistory(
        page.apps.map { app in
          let measured = history.memoryMb(app.path)
          return measured.isEmpty
            ? samples[app.path].flatMap { $0.isFootprint ? $0.memory.map { $0 / 1_048_576 } : nil } ?? [] : measured
        })
    }
    return history.memoryMb(env.path).isEmpty
      ? sampled.flatMap { $0.isFootprint ? $0.memory.map { $0 / 1_048_576 } : nil } ?? [] : history.memoryMb(env.path)
  }

  private func chart(_ icon: String, _ title: String, _ value: String, values: [Double], minimumPeak: Double)
    -> some View
  {
    Card(radius: Radius.control, border: nil, clipsContent: false) {
      VStack(alignment: .leading, spacing: Space.xs) {
        Label(title, systemImage: icon).foregroundStyle(Palette.secondary)
        Text(value).font(.stim(.headline)).monospacedDigit()
          .lineLimit(1).minimumScaleFactor(0.8)
        if values.count > 1 {
          Sparkline(values: values, minimumPeak: minimumPeak).frame(height: 28)
        }
      }
      .padding(Space.md)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
  }
}

private struct DiskCard: View {
  var breakdown: DiskBreakdown
  var apps: [Workspace] = []

  private func color(_ part: DiskBreakdown.Part) -> Color {
    switch part.kind {
    case .nodeModules: Palette.accent
    case .worktree: Palette.tertiary
    case .build: Palette.info
    }
  }

  var body: some View {
    Card(radius: Radius.control, border: nil, clipsContent: false) {
      VStack(alignment: .leading, spacing: Space.sm) {
        Label("Disk", systemImage: "internaldrive").foregroundStyle(Palette.secondary)
        Text(Format.fileSize(Int64(breakdown.total))).font(.stim(.headline)).monospacedDigit()
        GeometryReader { geo in
          HStack(spacing: 1) {
            ForEach(breakdown.parts) { part in
              Rectangle().fill(color(part))
                .frame(width: max(2, geo.size.width * CGFloat(part.bytes / max(breakdown.total, 1))))
            }
          }
          .frame(width: geo.size.width, alignment: .leading)
          .clipShape(RoundedRectangle(cornerRadius: Radius.small))
        }
        .frame(height: 6)
        .accessibilityHidden(true)
        VStack(spacing: Space.xs) {
          ForEach(breakdown.parts) { part in
            HStack(spacing: Space.sm) {
              StatusDot(color: color(part))
              Text(breakdown.label(of: part))
              Spacer(minLength: Space.sm)
              Text(Format.fileSize(Int64(part.bytes))).monospacedDigit().foregroundStyle(Palette.secondary)
            }
            .accessibilityElement(children: .combine)
          }
          if apps.count > 1 {
            if !breakdown.parts.contains(where: { $0.kind == .build }) {
              HStack(spacing: Space.sm) {
                StatusDot(color: Palette.info, filled: false)
                Text("Build output")
                Spacer(minLength: Space.sm)
                Text(apps.contains { $0.disk?.buildBytes != nil } ? Format.fileSize(0) : "\u{2014}")
                  .monospacedDigit().foregroundStyle(Palette.secondary)
              }
              .accessibilityElement(children: .combine)
            }
            ForEach(apps) { app in
              HStack(spacing: Space.sm) {
                Text(verbatim: WorktreePage.project(app)).lineLimit(1).truncationMode(.middle)
                  .help(WorktreePage.project(app))
                Spacer(minLength: Space.sm)
                Text(app.disk?.buildBytes.map { Format.fileSize(Int64($0)) } ?? "\u{2014}")
                  .monospacedDigit().fixedSize()
              }
              .foregroundStyle(Palette.secondary)
              .padding(.leading, Space.xl)
              .accessibilityElement(children: .combine)
            }
          }
          if let shared = breakdown.sharedNodeModules, shared > 0 {
            HStack(spacing: Space.sm) {
              StatusDot(color: Palette.tertiary, filled: false)
              Text("Shared with other folders")
              Spacer(minLength: Space.sm)
              Text(Format.fileSize(Int64(shared))).monospacedDigit()
            }
            .foregroundStyle(Palette.tertiary)
            .accessibilityElement(children: .combine)
            .help(
              "node_modules files that copy-on-write clones or hard links share with other folders. They are on disk once and are not counted above."
            )
          }
        }
        .font(.stim(.footnote))
      }
      .padding(Space.md)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .help(
      apps.count > 1
        ? "One shared checkout plus measured build outputs. A dash means the app has no measurement."
        : "The worktree folder, with node_modules counted on its own and without files cloned from other folders, plus Stim's build folder for this workspace"
    )
  }
}

/// Metro's port, health, latest bundle and logs.
struct MetroLogsSection: View {
  var env: Workspace
  var reportsBundles: Bool
  var showsHeading = true
  var appLabel: String? = nil
  var openLogs: () -> Void
  @Environment(\.workspaceAccess) private var access

  var body: some View {
    VStack(alignment: .leading, spacing: showsHeading ? Space.md : 0) {
      if showsHeading {
        HStack {
          SectionLabel(title: "Metro")
          Spacer(minLength: Space.sm)
          Button("Show Logs", action: openLogs)
            .buttonStyle(.stim(.plain))
            .fixedSize()
            .disabled(!access.isLocal)
            .help(access.unavailableReason ?? "Open Metro logs in the workspace log viewer")
        }
      }
      if let metro = env.metro, let health = env.metroHealth {
        HStack(spacing: Space.md) {
          VStack(alignment: .leading, spacing: Space.xs) {
            if let appLabel {
              Text(appLabel).font(.stim(.callout, weight: .semibold))
                .lineLimit(2).truncationMode(.middle).help(appLabel)
            }
            HStack(spacing: Space.sm) {
              StatusDot(
                color: health == .healthy ? Palette.success : health == .unhealthy ? Palette.error : Palette.tertiary,
                filled: health != .stopped)
              Text(":\(String(metro.port))").font(.stim(.callout, mono: true)).fixedSize()
              Text(health.rawValue).foregroundStyle(Palette.secondary)
            }.fixedSize()
          }
          Spacer(minLength: 0)
          if !showsHeading {
            Button("Show Logs", action: openLogs).buttonStyle(.stim(.plain)).fixedSize()
              .disabled(!access.isLocal).help(access.unavailableReason ?? "")
          }
        }
        .padding(Space.lg)
        .background(showsHeading ? Palette.groupedRow : .clear, in: RoundedRectangle(cornerRadius: Radius.control))
        .help(env.supervisor.map { "\($0.mode ?? "supervisor") \u{00B7} \(health.rawValue)" } ?? "Metro \(health.rawValue)")
      } else {
        InlineEmpty("No dev server")
      }
      TimelineView(.periodic(from: .now, by: 15)) { context in
        if let bundle = env.bundleLine(now: context.date, reportsBundles: reportsBundles) {
          Text(bundle.text)
            .foregroundStyle(
              bundle.tone == .error ? Palette.error : bundle.tone == .tertiary ? Palette.tertiary : Palette.secondary
            )
            .lineLimit(2)
            .padding([.horizontal, .bottom], showsHeading ? 0 : Space.lg)
        }
      }
    }
  }
}

struct WorktreeInspector: View {
  var environment: Task<[String: String], Never>
  var page: WorktreePage
  var stats: [String: Fetched<ProjectStats>]
  var machine: MachineUsage?
  var sampled: [String: UsageHistory]
  var history: OwnerHistory
  var reportsBundles: Bool
  var openLogs: (Workspace?, LogQuery) -> Void
  var openBuild: (BuildSheetSelection) -> Void

  private var cacheEntries: [WorktreePage.Entry] {
    ["ios", "android"].flatMap { platform in
      page.apps.filter { app in
        let project = stats[app.path]?.value?.project
        return platform == "ios" ? project?.ios != nil : project?.android != nil
      }.map { .init(path: $0.path, platform: platform) }
    }
  }

  var body: some View {
    let labeledApps = Array(zip(page.apps, page.appLabels))
    ScrollView {
      VStack(alignment: .leading, spacing: Space.xxxl) {
        if !page.buildEntries.isEmpty {
          VStack(alignment: .leading, spacing: Space.md) {
            SectionLabel(title: "Build")
            ForEach(page.buildEntries) { entry in
              if let app = page.apps.first(where: { $0.path == entry.path }) {
                buildEntry(entry, app: app)
              }
            }
          }
        }
        ResourcesSection(env: page.apps[0], machine: machine, history: history, sampled: nil, page: page, samples: sampled)
        if page.apps.contains(where: { $0.devServer != false }) {
          VStack(alignment: .leading, spacing: Space.md) {
            SectionLabel(title: "Metro")
            let metros = labeledApps.filter { $0.0.metro != nil }
            if metros.isEmpty {
              InlineEmpty("No dev server")
            } else {
              Card(clipsContent: false) {
                VStack(spacing: 0) {
                  ForEach(Array(metros.enumerated()), id: \.element.0.path) { index, entry in
                    if index > 0 { Rectangle().fill(Palette.separator).frame(height: 1) }
                    let (app, label) = entry
                    MetroLogsSection(
                      env: app, reportsBundles: reportsBundles, showsHeading: false, appLabel: label,
                      openLogs: {
                        var query = LogQuery()
                        query.sources = [.metro]
                        openLogs(app, query)
                      })
                  }
                }
              }
            }
          }
        }
        VStack(alignment: .leading, spacing: Space.md) {
          HStack {
            SectionLabel(title: "App logs")
            Spacer(minLength: Space.sm)
            Button("Show Logs") {
              var query = LogQuery()
              query.sources = [.client, .device]
              openLogs(nil, query)
            }.buttonStyle(.stim(.plain)).fixedSize()
          }
          Text("App runtime and device output").foregroundStyle(Palette.secondary)
        }
        WorkspaceWorkSection(env: page.apps[0], sessions: page.agents)
        if !cacheEntries.isEmpty || stats.values.contains(where: { $0.error != nil }) {
          VStack(alignment: .leading, spacing: Space.md) {
            SectionLabel(title: "Build cache \u{00B7} project")
            ForEach(page.apps) { app in
              if let error = stats[app.path]?.error {
                Label("Could not load stats: \(error)", systemImage: "exclamationmark.triangle")
                  .foregroundStyle(Palette.warning).textSelection(.enabled)
              }
            }
            ForEach(cacheEntries) { entry in
              if let project = stats[entry.path]?.value?.project,
                let platform = entry.platform == "ios" ? project.ios : project.android
              {
                BuildCacheStatCard(
                  title: platformName(entry.platform), platform: platform,
                  subtitle: page.subtitle(for: entry, among: cacheEntries))
              }
            }
          }
        }
        let warnings = page.apps.flatMap(\.warnings)
        if !warnings.isEmpty {
          VStack(alignment: .leading, spacing: Space.md) {
            SectionLabel(title: "Warnings")
            ForEach(Array(warnings.enumerated()), id: \.offset) { _, warning in
              Label(abbreviatingHome(warning), systemImage: "exclamationmark.triangle.fill")
                .foregroundStyle(Palette.warning).textSelection(.enabled)
            }
          }
        }
      }
      .font(.stim(.callout)).padding(Space.xl)
    }
  }

  @ViewBuilder private func buildEntry(_ entry: WorktreePage.Entry, app: Workspace) -> some View {
    BuildSection(
      environment: environment, env: app, openLogs: { openLogs(app, $0) }, openBuild: openBuild, onlyPlatform: entry.platform,
      projectSubtitle: page.subtitle(for: entry, among: page.buildEntries))
  }
}

struct WorkspaceWorkSection: View {
  var env: Workspace
  var merged: Bool? = nil
  var sessions: [AgentSession]? = nil
  var archive: ArchivedPage? = nil
  var openActions: () -> Void = {}

  var body: some View {
    let agents = sessions ?? AgentSession.associated(agents: env.agents, endedAgents: env.endedAgents)
    if env.worktree != nil || !agents.isEmpty {
      VStack(alignment: .leading, spacing: Space.md) {
        SectionLabel(title: "Work")
        if let worktree = env.worktree {
          Card(border: nil, clipsContent: false) {
            GitPopover(
              worktree: worktree, reviewChanges: {}, readOnly: true,
              branchFallback: archive?.workspace.names.title ?? "Detached HEAD"
            )
            .padding(Space.lg).frame(maxWidth: .infinity, alignment: .leading)
          }
          if merged ?? (worktree.git?.mergedInto != nil || worktree.merged == true), worktree.pullRequest?.state != "merged" {
            Pill("Merged", tone: .success)
          }
        }
        if let archive {
          if let head = archive.record.worktree.head {
            Text("Head \(head.prefix(12))").font(.stim(.footnote, mono: true)).textSelection(.enabled)
          }
          if let subject = archive.record.worktree.subject {
            Text(subject).foregroundStyle(Palette.secondary).textSelection(.enabled)
          }
        }
        if !agents.isEmpty { AgentSessionsSection(agents: agents, showsDuration: archive != nil) }
        if let actions = archive?.retention.first(where: { $0.title == "Agent actions" }) {
          if actions.expired {
            InlineEmpty("Agent actions expired")
          } else {
            Button("Show Agent Actions", action: openActions).buttonStyle(.stim())
          }
        }
      }
    }
  }
}
