import SwiftUI

private struct Comparison: Decodable, Identifiable {
    var id: String { name }
    var name = "", url = "", ref = "main"
    var platform: String? = nil
    var baseline, current, path: String?
    var change = "unknown"
    var reason: String?
    var title: String { name == "upstream" ? "直接上游" : name }
}

private struct Audit: Decodable {
    struct Subscription: Decodable {
        let url, ref, installed, version, versionMode: String?
        let pinnedInList: Bool
    }
    let subscription: Subscription
    let points: [Comparison]
    let changed, unknown: Int
    let token, relationship: String
    let reason: String?
}

struct UpstreamButton: View {
    let bridge: BridgeClient
    let id: String
    @State private var visible = false
    @State private var busy = false
    @State private var warning = ""
    @State private var report: Audit?
    @State private var draft: Comparison?
    @State private var adding = false
    @State private var removing = false

    private func load() async {
        busy = true
        defer { busy = false }
        do {
            report = try await bridge.skillRequest("upstream", ["id": AnyCodable(id)])
            warning = ""
        } catch {
            report = nil
            warning = error.localizedDescription
        }
    }

    private func save(_ row: Comparison, remove: Bool = false) async {
        guard let report else { return }
        busy = true
        defer { busy = false }
        var fields: [String: AnyCodable] = [
            "id": AnyCodable(id), "token": AnyCodable(report.token),
            "name": AnyCodable(row.name), "url": AnyCodable(row.url),
            "ref": AnyCodable(row.ref), "add": AnyCodable(adding), "remove": AnyCodable(remove),
            "native": AnyCodable(!adding && report.relationship == "native")
        ]
        if let baseline = row.baseline, !baseline.isEmpty { fields["baseline"] = AnyCodable(baseline) }
        if let platform = row.platform, !platform.isEmpty { fields["platform"] = AnyCodable(platform) }
        do {
            let _: [String: Bool] = try await bridge.skillRequest("saveUpstream", fields)
            draft = nil
            await load()
        } catch {
            warning = "未保存。请检查名称、仓库地址、分支和完整版本号，或关闭后重新核对。"
        }
    }

    var body: some View {
        Button {
            warning = ""
            draft = nil
            visible = true
        } label: {
            HStack(spacing: 5) {
                Label("上游", systemImage: "arrow.triangle.branch")
                if let report {
                    Text(String(report.changed)).monospacedDigit().padding(.horizontal, 5)
                        .background(Color.accentColor.opacity(0.15), in: Capsule())
                    if report.unknown > 0 { Text("未知 \(report.unknown)").foregroundStyle(.orange) }
                } else { Text("未查").foregroundStyle(.secondary) }
            }.fixedSize()
        }
        .controlSize(.small)
        .help("数字为上次检查中与基线不同的上游数。缺少基线、关系不明或无法读取单列为未知。")
        .sheet(isPresented: $visible) {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("上游 · " + id).font(.headline)
                    Spacer()
                    if busy { ProgressView().controlSize(.small) }
                    if draft == nil {
                        Button("重新检查") { Task { await load() } }
                        Button("完成") { visible = false }.keyboardShortcut(.cancelAction)
                    }
                }
                if !warning.isEmpty { Text(warning).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true) }
                if let report, let snapshot = draft {
                    editor(Binding(get: { draft ?? snapshot }, set: { draft = $0 }), report)
                } else if let report {
                    overview(report)
                }
            }.padding(20).frame(width: 562).font(.system(size: 12)).disabled(busy)
                .background(Color(nsColor: .windowBackgroundColor)).interactiveDismissDisabled(busy || draft != nil).task { await load() }
        }
    }

    private func overview(_ audit: Audit) -> some View {
        let sub = audit.subscription
        let version = sub.version ?? sub.installed.map { String($0.prefix(12)) } ?? "未知"
        let fixed = sub.versionMode == "pinned" ? "（固定）" : ""
        let pinned = sub.pinnedInList ? "开" : "关"
        let summary = "当前版本  \(version)\(fixed)    列表置顶  \(pinned)"
        return VStack(alignment: .leading, spacing: 10) {
            Text("订阅  " + (sub.url ?? id)).textSelection(.enabled)
            Text(summary).foregroundStyle(.secondary)
            Divider()
            HStack {
                Text("有变化 \(audit.changed)").foregroundStyle(Color.accentColor)
                Text("未知 \(audit.unknown)").foregroundStyle(.orange)
                Spacer()
                if !audit.points.contains(where: { $0.name == "upstream" }) {
                    Button("设置直接上游") { adding = true; draft = Comparison(name: "upstream") }
                }
                Button("添加对照") { adding = true; draft = Comparison() }
            }
            if audit.reason != nil { Text("无法确认原上游关系，请核对来源。").foregroundStyle(.orange) }
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(audit.points) { row in
                        HStack {
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(row.title).bold()
                                    if row.change == "changed" { Text("有变化").foregroundStyle(Color.accentColor) }
                                    else if row.change == "unchanged" { Text("与基线一致").foregroundStyle(.secondary) }
                                    else { Text(row.baseline == nil ? "未知 · 缺少基线" : "未知 · 无法比较").foregroundStyle(.orange) }
                                }
                                Text(row.url + " · " + row.ref).textSelection(.enabled)
                                Text("基线  " + short(row.baseline) + "     当前  " + short(row.current)).monospaced().foregroundStyle(.secondary)
                                if let path = row.path { Text("仅比较 " + path) }
                            }
                            Spacer()
                            Button("编辑") { adding = false; draft = row }
                        }.padding(.vertical, 4)
                        Divider()
                    }
                }
            }.frame(height: 235)
            Text("只有保存才会改变基线。此处的比较不改变订阅版本和列表置顶。").foregroundStyle(.secondary)
        }
    }

    private func short(_ value: String?) -> String { value.map { String($0.prefix(12)) } ?? "—" }

    private func editor(_ row: Binding<Comparison>, _ audit: Audit) -> some View {
        let value = row.wrappedValue
        let native = !adding && value.name == "upstream" && audit.relationship == "native"
        return VStack(alignment: .leading, spacing: 12) {
            if adding && value.id != "upstream" {
                TextField("对照名称（字母、数字、短横线或下划线）", text: row.name)
            } else { Text(value.title).bold() }
            TextField("仓库地址", text: row.url).disabled(native)
            HStack {
                TextField("分支或版本", text: row.ref).disabled(native)
                Picker("平台", selection: Binding(get: { row.wrappedValue.platform ?? "" }, set: { row.wrappedValue.platform = $0 })) {
                    ForEach(["", "github", "gitlab", "forgejo", "git"], id: \.self) { name in
                        Text(name.isEmpty ? "自动" : name).tag(name)
                    }
                }.frame(width: 170).disabled(native)
            }
            Text("比较基线").fontWeight(.medium)
            TextField("完整版本号，留空表示未知", text: Binding(get: { row.wrappedValue.baseline ?? "" }, set: { row.wrappedValue.baseline = $0 }))
            if let current = value.current {
                Text("上次检查  " + current).textSelection(.enabled).font(.caption.monospaced())
                Button("填入上次检查的版本") { row.wrappedValue.baseline = current }
            }
            Text("更换地址或分支时，请同时核对基线。保存不会改变订阅或安装版本。").foregroundStyle(.secondary)
            HStack {
                if !adding {
                    Button("移除比较", role: .destructive) { removing = true }
                        .confirmationDialog("移除这条比较和基线？", isPresented: $removing) {
                            Button("移除", role: .destructive) { Task { await save(value, remove: true) } }
                        }
                }
                Spacer()
                Button("取消") { warning = ""; draft = nil }.keyboardShortcut(.cancelAction)
                Button("保存") { Task { await save(value) } }.buttonStyle(.borderedProminent)
                    .disabled(value.name.isEmpty || value.url.isEmpty || value.ref.isEmpty)
            }
        }
    }
}
