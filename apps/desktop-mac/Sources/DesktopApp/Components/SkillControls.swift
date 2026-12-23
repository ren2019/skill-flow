import SwiftUI

@MainActor @Observable final class SkillControls {
    var modified = [String: Set<String>]()
    var filter: String?
    private var revision = 0

    func refresh(_ bridge: BridgeClient) async {
        struct Groups: Decodable { let groups: [String: Set<String>] }
        revision += 1
        let current = revision
        let reply: Groups? = try? await bridge.skillRequest("modified")
        guard current == revision else { return }
        modified = reply?.groups ?? [:]
        if let filter, modified[filter]?.isEmpty != false { self.filter = nil }
    }
}

struct InvocationControls: View {
    let bridge: BridgeClient
    let controls: SkillControls
    let id: String
    private struct Rule: Decodable {
        let manual, auto, manualDefault, autoDefault, canSync, sync, modified: Bool
        let token: String
        let codex: Bool?
    }
    @State private var rule: Rule?
    @State private var message = ""
    @State private var busy = false

    private func update(_ action: String? = nil) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        var fields = ["id": AnyCodable(id)]
        if let action, let rule {
            fields["action"] = AnyCodable(action)
            fields["token"] = AnyCodable(rule.token)
        }
        do {
            rule = try await bridge.skillRequest(action == nil ? "rule" : "toggle", fields)
            message = ""
        } catch {
            rule = nil
            message = error.localizedDescription
        }
        if action != nil { await controls.refresh(bridge) }
    }

    private func setting(_ label: String, _ key: String, _ value: Bool, _ inherited: Bool) -> some View {
        HStack(spacing: 6) {
            Toggle(label, isOn: Binding(get: { value }, set: { _ in Task { await update(key) } }))
                .toggleStyle(.switch)
            Text(value == inherited ? (value ? "默认开" : "默认关") : (inherited ? "默认开 · 已关" : "默认关 · 已开"))
                .foregroundStyle(.secondary)
        }.fixedSize()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let rule {
                HStack(spacing: 16) {
                    Text("Claude Code").fontWeight(.medium)
                    setting("手动调用", "manual", rule.manual, rule.manualDefault)
                        .help("关闭后从菜单隐藏，也无法直接按名称调用。")
                    setting("自动调用", "auto", rule.auto, rule.autoDefault)
                        .help("允许 Claude 根据任务自行使用此技能。")
                }
                HStack {
                    Toggle("同步 Codex 自动调用", isOn: Binding(get: { rule.sync }, set: { _ in Task { await update("sync") } }))
                        .toggleStyle(.checkbox).disabled(!rule.canSync)
                        .help("只同步自动调用。取消后恢复 Codex 来源设置，仍能手动使用。")
                    Text(rule.canSync ? (rule.codex == true ? "当前开" : "当前关") : "需可修改的独立副本")
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button("恢复默认") { Task { await update("restore") } }
                        .disabled(!rule.modified && !rule.sync)
                }
            } else if !message.isEmpty {
                HStack {
                    Text(message).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    Button("重新核对") { Task { await update() } }
                }
            } else { Text("正在核对调用设置…").foregroundStyle(.secondary) }
        }
        .controlSize(.small).font(.system(size: 12)).disabled(busy)
        .task { await update() }
    }
}

struct ToolReview: Identifiable, Decodable {
    var id: String { title ?? "?" }
    let matched: Bool
    var title, message, detail, sourceId, next, review, action, confirm: String?

    static func lookup(_ bridge: BridgeClient, query: String, previous: ToolReview? = nil) async -> ToolReview {
        var payload = ["query": AnyCodable(query)]
        if let previous {
            if let review = previous.review { payload["review"] = AnyCodable(review) }
            if let action = previous.action { payload["action"] = AnyCodable(action) }
            if let confirm = previous.confirm { payload["confirm"] = AnyCodable(confirm) }
        }
        do { return try await bridge.skillRequest("tool", payload) }
        catch {
            return ToolReview(matched: true, title: "未能完成核对", message: "请检查软件清单和现有安装记录。不会自动重试。", detail: error.localizedDescription)
        }
    }
}

struct ToolSheet: View {
    let bridge: BridgeClient
    let query: String
    @State var result: ToolReview
    let open: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var busy = false
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(result.title ?? "未匹配到工具").font(.title3.bold())
            Text(result.message ?? "请核对完整名称或地址。普通技能可以从原有导入入口添加。")
                .fixedSize(horizontal: false, vertical: true)
            if let detail = result.detail {
                DisclosureGroup("查看详情", isExpanded: $expanded) {
                    ScrollView { Text(detail).font(.caption).textSelection(.enabled) }.frame(maxHeight: 110)
                }
            }
            HStack {
                if busy { ProgressView().controlSize(.small) }
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                if let next = result.next {
                    Button(next) {
                        busy = true
                        Task {
                            result = await ToolReview.lookup(bridge, query: query, previous: result)
                            expanded = false
                            busy = false
                        }
                    }.buttonStyle(.borderedProminent)
                } else if let source = result.sourceId {
                    Button("查看来源") { dismiss(); open(source) }.buttonStyle(.borderedProminent)
                }
            }
        }.disabled(busy).interactiveDismissDisabled(busy).padding(22).frame(width: 430).background(Color(nsColor: .windowBackgroundColor))
    }
}
