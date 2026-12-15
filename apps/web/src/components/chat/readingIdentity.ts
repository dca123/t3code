import type { StandingRole } from "../standingAgents";

export function readingIdentity(title: string, role?: StandingRole) {
  if (role === "personal") return "personal";
  switch (title.trim().toLowerCase()) {
    case "completeflight":
    case "complete flight":
      return "flight";
    case "personal":
      return "personal";
    case "study":
      return "study";
    default:
      return role === "project" ? "project" : undefined;
  }
}
