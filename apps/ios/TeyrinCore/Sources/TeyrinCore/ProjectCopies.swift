import Foundation

/// A computer and the cloud hold the same project under different ids. This
/// shows it once, in the place it has on the computer.
struct JoinedProjects {
    var projects: [Project] = []
    fileprivate var shownIds: [String: String] = [:]
    fileprivate var cloudIds: [String: String] = [:]

    /// The id on the list for a project named by either of its ids.
    func shownId(_ projectId: String?) -> String? { projectId.map { shownIds[$0] ?? $0 } }

    /// The id the owner's other devices know the project by.
    func cloudId(_ projectId: String?) -> String? { projectId.map { cloudIds[$0] ?? $0 } }

    init() {}

    init(computer: [Project], cloud: [Project]) {
        var shown: [String: Project] = [:]
        var order: [String] = []
        var idByName: [String: String] = [:]
        for project in computer where shown[project.id] == nil {
            shown[project.id] = project
            order.append(project.id)
            let cloudId = Self.cloudProjectId(project.name)
            if idByName[Self.plainName(project.name)] == nil { idByName[Self.plainName(project.name)] = project.id }
            if shownIds[cloudId] == nil { shownIds[cloudId] = project.id }
            cloudIds[project.id] = cloudId
        }
        var linked = Set<String>()
        for copy in cloud {
            let name = Self.plainName(copy.name)
            guard let same = shown[copy.id] != nil ? copy.id : idByName[name] ?? shownIds[copy.id] else {
                shown[copy.id] = copy
                order.append(copy.id)
                idByName[name] = copy.id
                let cloudId = Self.cloudProjectId(copy.name)
                if shownIds[cloudId] == nil { shownIds[cloudId] = copy.id }
                continue
            }
            if same != copy.id { shownIds[copy.id] = same }
            if cloudIds[same] != nil {
                // A project made on a phone can have two copies. Either leads back here.
                if linked.insert(same).inserted { cloudIds[same] = copy.id }
            } else if shown[same]?.parentProjectId == nil {
                shown[same]?.parentProjectId = copy.parentProjectId
            }
        }
        projects = order.compactMap { id in
            guard var project = shown[id] else { return nil }
            project.parentProjectId = shownId(project.parentProjectId)
            return project
        }
    }

    /// The id a computer gives a project in the cloud, which it makes from the name.
    static func cloudProjectId(_ name: String) -> String {
        "syncproj_\(CloudSyncCrypto.sha256Hex(plainName(name)).prefix(16))"
    }

    private static func plainName(_ name: String) -> String {
        name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            .replacingOccurrences(of: #"[\s\p{Z}]+"#, with: " ", options: .regularExpression)
    }
}

/// A project on the list, with the projects that sit inside it.
public struct ProjectGroup: Equatable, Identifiable, Sendable {
    public var project: Project
    public var children: [Project]
    public var id: String { project.id }

    public func contains(_ id: String?) -> Bool {
        id == project.id || children.contains { $0.id == id }
    }

    /// The list has one level. Anything deeper, or inside a project that is not
    /// here, stands on its own rather than going missing.
    public static func organise(_ projects: [Project]) -> [ProjectGroup] {
        let listed = projects.filter { $0.id != "workspace_root" }
        let byId = Dictionary(listed.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        func parent(of project: Project) -> Project? {
            guard let id = project.parentProjectId, !id.isEmpty, id != project.id else { return nil }
            return byId[id]
        }
        var children: [String: [Project]] = [:]
        var top: [Project] = []
        for project in listed {
            if let above = parent(of: project), parent(of: above) == nil {
                children[above.id, default: []].append(project)
            } else {
                top.append(project)
            }
        }
        return top.map { ProjectGroup(project: $0, children: children[$0.id] ?? []) }
    }
}
