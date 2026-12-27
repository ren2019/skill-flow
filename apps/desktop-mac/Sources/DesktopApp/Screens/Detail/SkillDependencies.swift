import SwiftUI

struct DependencyIndex: Decodable, Sendable {
    struct Skill: Decodable {
        let leafId: String
        let title, role: String?
    }
    struct Program: Decodable {
        let document: String?
        let instance, owner: String
        let usages: [Skill]
        var key: String { document ?? instance }
        var title: String {
            if document?.hasPrefix("npm-") == true, let part = instance.components(separatedBy: "/node_modules/").last {
                return part
            }
            return document ?? URL(fileURLWithPath: instance).lastPathComponent
        }
    }
    struct Link: Decodable { let from, to: Skill }
    let choices: [Skill]
    let available: [String]
    let programs: [Program]
    let links: [Link]

    static func load(_ bridge: BridgeClient) async throws -> Self {
        try await bridge.skillRequest("dependencies", ["action": AnyCodable("list")])
    }

    func programs(for id: String) -> [Program] {
        programs.filter { $0.usages.contains { $0.leafId == id } }
    }

    func title(_ id: String) -> String {
        choices.first { $0.leafId == id }?.title ?? id
    }

    func summary(_ id: String) -> String? {
        let count = programs(for: id).count
        let linked = links.filter { $0.from.leafId == id }.count
        return count + linked == 0 ? nil : "依赖 · \(count) 个程序 · \(linked) 个技能"
    }
}

struct DependencyCheck: Decodable, Sendable {
    let instance, installation, update: String
    let current, latest, reason: String?
    let located: Bool?
    var label: String {
        let status = ["installed": "已安装", "absent": "未安装", "failed": "核查失败"][installation] ?? "安装未知"
        let state = ["available": "可升级", "current": "最新", "ahead": "本地较新", "unmanaged": "未托管"][update] ?? "更新未知"
        let mismatch = located == false ? "命令路径未核实" : nil
        return [status, current ?? "版本未知", state, latest, mismatch, "运行未验证"].compactMap { $0 }.joined(separator: "  ·  ")
    }
}

@MainActor @Observable final class DependencyChecks {
    nonisolated init() {}
    var rows: [DependencyCheck] = []
}

struct SkillDependencyPage: View {
    let bridge: BridgeClient
    let id: String
    @Binding var index: DependencyIndex?
    @State private var mode = "npm"
    @State private var role = "companion"
    @State private var package = ""
    @State private var bin = ""
    @State private var prefix = ""
    @State private var file = ""
    @State private var warning = ""
    @State private var message = ""
    @State private var busy = false
    @State private var approval: Approval?

    private struct Reply: Decodable {
        let confirmation, summary, details, version, status: String?
        let checks: [DependencyCheck]?
    }
    private struct Approval: Identifiable {
        let id = UUID()
        let reply: Reply
        let fields: [String: String]
    }

    private func send(_ fields: [String: String]) {
        guard !busy else { return }
        busy = true
        message = ""
        warning = ""
        let request = fields.merging(["skill": id]) { _, new in new }
        Task {
            defer { busy = false }
            do {
                let reply: Reply = try await bridge.skillRequest("dependencies", request.mapValues { AnyCodable($0) })
                if reply.summary != nil {
                    approval = Approval(reply: reply, fields: request)
                } else if let rows = reply.checks {
                    bridge.dependencyChecks.rows = rows
                    message = "已检查 \(rows.count) 个程序，未执行升级。"
                } else {
                    bridge.dependencyChecks.rows = []
                    index = try await DependencyIndex.load(bridge)
                    if fields["action"] == "update" {
                        message = "已升级并复查安装。\(reply.version ?? "") 运行未验证。"
                    } else {
                        message = fields["action"] == "unlink" ? "已解除关联，安装与配置保留。" : "已保存关联。"
                    }
                }
            } catch { warning = error.localizedDescription }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("配套程序与关联技能").font(.headline)
                if busy { ProgressView().controlSize(.small) }
                Spacer()
                Button("检查依赖") { send(["action": "check"]) }
            }
            if !warning.isEmpty { Text(warning).foregroundStyle(.red).textSelection(.enabled) }
            if !message.isEmpty { Text(message).foregroundStyle(.secondary) }
            if let index {
                ForEach(index.programs(for: id), id: \.instance) { program in
                    programRow(program, index)
                    Divider()
                }
                ForEach(index.links.filter { $0.from.leafId == id }, id: \.to.leafId) { link in
                    HStack {
                        Label(index.title(link.to.leafId), systemImage: "link")
                        Spacer()
                        Button("解除关联") { send(["action":"unlink", "target":link.to.leafId]) }
                    }
                }
                ForEach(index.links.filter { $0.to.leafId == id }, id: \.from.leafId) { link in
                    Text("被 " + index.title(link.from.leafId) + " 引用").foregroundStyle(.secondary)
                }
                if index.summary(id) == nil { Text("还没有依赖。").foregroundStyle(.secondary) }
                addControls(index)
            } else { Text("未读取到依赖清单").foregroundStyle(.secondary) }
        }
        .font(.callout)
        .controlSize(.small)
        .disabled(busy)
        .sheet(item: $approval) { plan in
            VStack(alignment: .leading, spacing: 14) {
                Text(plan.fields["action"] == "update" ? "单项升级预览" : "核对托管范围").font(.headline)
                Text(plan.reply.summary ?? "").textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                DisclosureGroup("完整配置和检查证据") {
                    ScrollView { Text(plan.reply.details ?? "").font(.system(.caption, design: .monospaced)).textSelection(.enabled) }
                        .frame(height: 190)
                }
                HStack {
                    Spacer()
                    Button("取消") { approval = nil }.keyboardShortcut(.cancelAction)
                    if let token = plan.reply.confirmation {
                        Button(plan.fields["action"] == "update" ? "仅升级此程序" : "确认关联") {
                            approval = nil
                            send(plan.fields.merging(["confirm": token]) { _, new in new })
                        }
                    }
                }
            }.padding(22).frame(width: 530).background(Color(nsColor: .windowBackgroundColor))
        }
    }

    private func programRow(_ p: DependencyIndex.Program, _ index: DependencyIndex) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack {
                Text(p.title).fontWeight(.semibold)
                Text(p.usages.first { $0.leafId == id }?.role == "primary" ? "主程序" : "附属程序")
                Spacer()
                if p.owner == id && p.document != nil {
                    Button("升级预览") { send(["action":"update", "program":p.key]) }
                }
                if p.owner == id && p.usages.count > 1 {
                    Menu("转移维护权") {
                        ForEach(p.usages.filter { $0.leafId != id }, id: \.leafId) { skill in
                            Button(skill.leafId) { send(["action":"transfer","program":p.key,"target":skill.leafId]) }
                        }
                    }.fixedSize()
                } else {
                    Button("解除关联") { send(["action":"unlink","program":p.key]) }
                }
            }
            Text("维护 · \(index.title(p.owner))   /   \(p.usages.count) 个技能使用")
                .help(p.usages.map(\.leafId).joined(separator: "\n"))
            Text(p.instance).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
            if let row = bridge.dependencyChecks.rows.first(where: { $0.instance == p.instance }) {
                Text(row.label).font(.caption).foregroundStyle(.secondary)
                if row.installation == "unknown", let reason = row.reason { Text(reason).foregroundStyle(.orange) }
            }
        }
    }

    private func addControls(_ index: DependencyIndex) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Picker("添加", selection: $mode) {
                Text("接管 npm").tag("npm")
                Text("引用已有程序").tag("reference")
                Text("本地程序").tag("local")
                Text("关联技能").tag("skill")
            }.pickerStyle(.segmented).labelsHidden()
            if mode != "skill" {
                Picker("角色", selection: $role) {
                    Text("附属程序").tag("companion")
                    Text("主程序").tag("primary")
                }.fixedSize()
            }
            switch mode {
            case "npm":
                HStack {
                    TextField("全局包名", text: $package)
                    TextField("命令名", text: $bin)
                }
                TextField("原 npm 全局前缀（绝对路径）", text: $prefix)
                Button("预览接管") {
                    send(["action":"add","npm":package,"bin":bin,"prefix":prefix,"role":role])
                }.disabled(package.isEmpty || bin.isEmpty || prefix.isEmpty)
            case "local":
                TextField("可执行文件绝对路径", text: $file)
                Button("添加本地程序") { send(["action":"add","program":file,"role":role]) }.disabled(file.isEmpty)
            case "skill":
                Menu("选择其他技能") {
                    ForEach(index.choices.filter { $0.leafId != id }, id: \.leafId) { skill in
                        Button(skill.leafId) { send(["action":"link","target":skill.leafId]) }
                    }
                }
            default:
                if index.available.isEmpty { Text("没有已有托管记录。") }
                else {
                    Menu("选择已有程序") {
                        ForEach(index.available, id: \.self) { key in
                            Button(index.programs.first { $0.key == key }?.instance ?? key) {
                                send(["action":"link","program":key,"role":role])
                            }
                        }
                    }
                }
            }
            Text("检查只读取状态。每个程序单独确认升级，解除关联不会卸载。").font(.caption).foregroundStyle(.secondary)
        }
        .padding(.top, 6)
    }
}
