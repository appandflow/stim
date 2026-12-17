import Foundation
import Testing

@testable import StimKit

private let stim = CLICompatibility.compatible(SemanticVersion("1.12.0")!)

private func node(_ output: String?) -> CLICompatibility {
  CLICompatibility.check(
    executable: output == nil ? nil : "/opt/homebrew/bin/node", versionOutput: output, minimum: SetupChecks.nodeMinimum)
}

@Test func cliStepWaitsOnNodeOnlyWhenStimIsMissing() {
  #expect(SetupChecks(stim: .missing, node: node("v22.12.0\n")).state(of: .cli) == .pending)
  #expect(SetupChecks(stim: .missing, node: node("v22.11.0\n")).state(of: .cli) == .blocked)
  #expect(SetupChecks(stim: .missing, node: node(nil)).state(of: .cli) == .blocked)
  #expect(SetupChecks(stim: .outdated(found: "1.10.0"), node: node("v24.1.0\n")).state(of: .cli) == .pending)
  #expect(SetupChecks(stim: .missing).state(of: .cli) == .checking)
  #expect(SetupChecks(stim: stim, node: node(nil)).state(of: .cli) == .done)
}

@Test func deniedNotificationsNeedSystemSettingsAndABundlelessBuildSkipsThem() {
  #expect(SetupChecks(notifications: .notDetermined).state(of: .notifications) == .pending)
  #expect(SetupChecks(notifications: .denied).state(of: .notifications) == .blocked)
  #expect(SetupChecks(notifications: .allowed).state(of: .notifications) == .done)
  #expect(SetupChecks(notifications: .unavailable).state(of: .notifications) == .notApplicable)
  #expect(SetupChecks().state(of: .notifications) == .checking)
}

@Test func opensOnTheSummaryWhenEverythingIsAlreadySetUp() {
  let ready = SetupChecks(
    stim: stim, node: node("v22.22.2\n"), skillPath: "/Users/me/.agents/skills/stim/SKILL.md", skillChecked: true,
    notifications: .unavailable)
  #expect(ready.isComplete)
  #expect(ready.startStep(resuming: nil) == .done)
  #expect(ready.startStep(resuming: .skill) == .skill)

  var denied = ready
  denied.notifications = .denied
  #expect(!denied.isComplete)

  var noSkill = ready
  noSkill.skillPath = nil
  #expect(!noSkill.isComplete)
  #expect(noSkill.startStep(resuming: nil) == .welcome)

  var unchecked = ready
  unchecked.skillChecked = false
  unchecked.skillPath = nil
  #expect(unchecked.state(of: .skill) == .checking)
  #expect(!unchecked.isComplete)
}

@Test func pairedPhoneIsDoneEvenWhenTailscaleIsDownAndOnlyReportedDowntimeBlocksPairing() {
  #expect(SetupChecks().state(of: .phone) == .pending)
  #expect(SetupChecks(phone: PhoneSetup(servesPhones: false, tailscaleRunning: nil)).state(of: .phone) == .pending)
  #expect(SetupChecks(phone: PhoneSetup(servesPhones: true)).state(of: .phone) == .pending)
  #expect(SetupChecks(phone: PhoneSetup(servesPhones: true, checkingListener: true)).state(of: .phone) == .checking)
  let down = PhoneSetup(servesPhones: true, tailscaleRunning: false, routeState: "missing")
  #expect(SetupChecks(phone: down).state(of: .phone) == .blocked)
  #expect(
    SetupChecks(phone: PhoneSetup(servesPhones: true, tailscaleRunning: true, routeState: "missing")).state(of: .phone)
      == .pending)
  var paired = down
  paired.hasPhone = true
  #expect(SetupChecks(phone: paired).state(of: .phone) == .done)
}

@Test func optionalPhonePairingNeverPreventsCompletionOrCompletesMissingRequiredSteps() {
  for phone in [PhoneSetup(), PhoneSetup(tailscaleRunning: false), PhoneSetup(hasPhone: true)] {
    var ready = setUp
    ready.phone = phone
    #expect(ready.isComplete)
    #expect(ready.startStep(resuming: nil) == .done)
    ready.skillPath = nil
    #expect(!ready.isComplete)
    #expect(ready.startStep(resuming: nil) == .welcome)
  }
}

@Test func findsTheSkillWhereverTheSkillsCLIPutIt() {
  let home = "/Users/me"
  #expect(
    SetupChecks.installedSkill(home: home) { $0 == "/Users/me/.claude/skills/stim/SKILL.md" }
      == "/Users/me/.claude/skills/stim/SKILL.md")
  #expect(
    SetupChecks.installedSkill(home: home) { $0.hasSuffix("/stim/SKILL.md") }
      == "/Users/me/.agents/skills/stim/SKILL.md")
  #expect(SetupChecks.installedSkill(home: home) { $0.contains("other-skill") } == nil)
}

@Test func checkStepIsDoneOnlyWhenEveryCommandPassedAndNeedsAttentionWhenOneFailed() {
  #expect(SetupChecks().state(of: .check) == .notApplicable)
  #expect(SetupChecks(xcodeCheck: .passed, javaCheck: .passed).state(of: .check) == .notApplicable)
  #expect(SetupChecks(xcodeCheck: .passed, javaCheck: .passed, projectCheck: .passed).state(of: .check) == .done)
  #expect(SetupChecks(xcodeCheck: .passed, projectCheck: .failed).state(of: .check) == .blocked)
  #expect(SetupChecks(xcodeCheck: .failed).state(of: .check) == .blocked)
}

@Test func readsXcodeAndJavaVersions() {
  #expect(MachineCheck.xcode("Xcode 26.0\nBuild version 17A324\n") == "Xcode 26.0")
  #expect(
    MachineCheck.xcode(
      "xcode-select: error: tool 'xcodebuild' requires Xcode, but active developer directory '/Library/Developer/CommandLineTools' is a command line tools instance\n"
    ) == nil)
  #expect(
    MachineCheck.java(
      "openjdk version \"17.0.12\" 2024-07-16\nOpenJDK Runtime Environment Zulu17.52+17-CA (build 17.0.12+7-LTS)\n")
      == "17.0.12")
  #expect(MachineCheck.java("The operation couldn't be completed. Unable to locate a Java Runtime.\n") == nil)
}

@Test func findsTheAndroidSDKInStimsOrder() {
  let exists: (String) -> Bool = { ["/sdk/home", "/sdk/root", "/Users/me/Library/Android/sdk"].contains($0) }
  #expect(
    MachineCheck.androidSDK(
      environment: ["ANDROID_HOME": "/sdk/home", "ANDROID_SDK_ROOT": "/sdk/root"], home: "/Users/me",
      exists: exists) == "/sdk/home")
  #expect(
    MachineCheck.androidSDK(environment: ["ANDROID_SDK_ROOT": "/sdk/root"], home: "/Users/me", exists: exists)
      == "/sdk/root")
  #expect(MachineCheck.androidSDK(environment: [:], home: "/Users/me", exists: exists) == "/Users/me/Library/Android/sdk")
  #expect(MachineCheck.androidSDK(environment: ["ANDROID_HOME": "/gone"], home: "/Users/me", exists: exists) == nil)
}

private func withProgress(_ body: (SetupGuideProgress) -> Void) throws {
  let suite = "SetupGuideTests-\(UUID().uuidString)"
  let defaults = try #require(UserDefaults(suiteName: suite))
  defer { defaults.removePersistentDomain(forName: suite) }
  body(SetupGuideProgress(defaults))
}

private let setUp = SetupChecks(
  stim: stim, node: node("v22.22.2\n"), skillPath: "/Users/me/.agents/skills/stim/SKILL.md", skillChecked: true,
  notifications: .allowed)

@Test func guideOpensUntilClosedAndReopensOnTheStepARestartSaved() throws {
  var missing = setUp
  missing.skillPath = nil
  let suite = "SetupGuideTests-\(UUID().uuidString)"
  let defaults = try #require(UserDefaults(suiteName: suite))
  defer { defaults.removePersistentDomain(forName: suite) }
  let progress = SetupGuideProgress(defaults)
  #expect(progress.stepAtLaunch(missing) == .welcome)
  defaults.set(SetupStep.check.rawValue, forKey: SetupGuideProgress.resumeKey)
  #expect(progress.stepAtLaunch(missing) == .check)
  progress.resumed()
  #expect(progress.stepAtLaunch(missing) == .welcome)

  progress.finish()
  #expect(progress.stepAtLaunch(missing) == nil)

  defaults.set(SetupStep.cli.rawValue, forKey: SetupGuideProgress.resumeKey)
  #expect(progress.stepAtLaunch(missing) == .cli)
  progress.finish()
  #expect(progress.resumeStep == nil)
  #expect(progress.stepAtLaunch(missing) == nil)
}
@Test func anExistingUserWhoIsAlreadySetUpNeverSeesTheGuideAtLaunch() throws {
  try withProgress { progress in
    #expect(progress.stepAtLaunch(setUp) == nil)
    var lostSkill = setUp
    lostSkill.skillPath = nil
    #expect(progress.stepAtLaunch(lostSkill) == nil)
  }
  try withProgress { progress in
    var stillChecking = setUp
    stillChecking.notifications = nil
    #expect(progress.stepAtLaunch(stillChecking) == .welcome)
  }
}

@Test func skippingOnboardingHidesTheGuideForOneRunWithoutRecordingCompletion() throws {
  var missing = setUp
  missing.skillPath = nil
  let suite = "SetupGuideTests-\(UUID().uuidString)"
  let defaults = try #require(UserDefaults(suiteName: suite))
  defer { defaults.removePersistentDomain(forName: suite) }
  let fromEnvironment = SetupGuideProgress(defaults, environment: ["STIM_DESKTOP_SKIP_ONBOARDING": "1"])
  defaults.set(SetupStep.cli.rawValue, forKey: SetupGuideProgress.resumeKey)
  #expect(fromEnvironment.stepAtLaunch(missing) == nil)
  #expect(!defaults.bool(forKey: SetupGuideProgress.completedKey))
  defaults.removeObject(forKey: SetupGuideProgress.resumeKey)

  defaults.set(true, forKey: SetupGuideProgress.skipDefaultsKey)
  let fromArgument = SetupGuideProgress(defaults, environment: [:])
  #expect(fromArgument.skipsOnboarding)
  #expect(fromArgument.stepAtLaunch(missing) == nil)
  #expect(!defaults.bool(forKey: SetupGuideProgress.completedKey))
  defaults.set(false, forKey: SetupGuideProgress.skipDefaultsKey)
  #expect(SetupGuideProgress(defaults, environment: ["STIM_DESKTOP_SKIP_ONBOARDING": "0"]).stepAtLaunch(missing) == .welcome)
}

@Test func commandOutputLosesItsColorCodes() {
  #expect(
    "\u{1B}[38;5;250m\u{2588}\u{2588}\u{1B}[0m skills \u{1B}[1;38;2;1;2;3mv1\u{1B}[39m".strippingANSI
      == "\u{2588}\u{2588} skills v1")
  #expect("\u{1B}]8;;https://example.com\u{07}link\u{1B}]8;;\u{07}\u{1B}[2K".strippingANSI == "link")
  #expect("added 1 package".strippingANSI == "added 1 package")
}
