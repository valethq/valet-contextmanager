import { isAbsolute } from "node:path";
import { sessionProject } from "./session-project";
import type { PluginContext, Role } from "@valethq/sdk";
import { type Skill, discoverSkills, readSkill, skillRoots, visibleTo } from "./skills";
import { skillsEnabled } from "./settings";

/** Skills the session's project exposes to this role; empty when skills are off or the session is unknown. */
export async function loadSkills(
  ctx: PluginContext,
  sessionId: string,
  role: Role,
  nativeProviderId?: string,
): Promise<Skill[]> {
  const session = ctx.store.sessions.get(sessionId);
  const project = session && sessionProject(ctx, session);
  if (!project || !skillsEnabled(ctx, project.id)) return [];
  const roots = skillRoots(project.workspaceDir, project.settings, ctx.paths.valetHome);
  if (roots === null) return [];
  const local = new Map(
    (await discoverSkills(roots, ctx.log)).map((skill) => [skill.name.toLowerCase(), skill]),
  );
  const hidden = new Set<string>();
  const providers = ctx.scopes?.all("skill-catalog") ?? [];
  for (const { key, impl } of providers) {
    try {
      for (const skill of await impl.list({ sessionId, projectId: project.id, role })) {
        const name = skill.name.toLowerCase();
        if (!name || !isAbsolute(skill.dir)) continue;
        if (nativeProviderId && skill.nativeProviders?.includes(nativeProviderId)) {
          local.delete(name);
          hidden.add(name);
        }
        if (hidden.has(name) || local.has(name)) continue;
        const parsed =
          skill.description && skill.minRole
            ? {
                name: skill.name,
                dir: skill.dir,
                description: skill.description,
                minRole: skill.minRole,
                source: "catalog" as const,
                revision: skill.revision,
              }
            : await readSkill(skill.dir, "catalog", skill.name);
        if (parsed) local.set(name, { ...parsed, revision: skill.revision });
      }
    } catch (error) {
      ctx.log.warn("skill catalog unavailable", { provider: key, error: String(error) });
    }
  }
  return visibleTo([...local.values()], role);
}
