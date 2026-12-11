import { Service } from "@opencode/client/service";
import type { AgentConfig } from "../daemon/agent-config";
import { validateServiceUrl } from "./binding";
import { AgentUnavailableError } from "./errors";
import type { AgentDiscovery, ResolvedAgentService } from "./opencode-adapter";

const managedDiscovery: AgentDiscovery = {
  async discover() {
    // No version equality filter and no service lifecycle operation. Importing this module performs no discovery.
    const endpoint = await Service.discover();
    if (!endpoint) return null;
    // Defer handing out discovery headers until the resolver accepts the endpoint.
    return {url:endpoint.url,get headers() { return Service.headers(endpoint); }};
  },
};
export function requireAgentConfig(config: AgentConfig | null): AgentConfig {
  if (!config) throw new AgentUnavailableError("Thoughtloom agents are not configured");
  return config;
}
export async function resolveAgentService(config: AgentConfig, discovery: AgentDiscovery = managedDiscovery): Promise<ResolvedAgentService> {
  try {
    const {service} = config;
    if ("url" in service && service.discover !== true) {
      return {url:validateServiceUrl(service.url),...(service.token === undefined ? {} : {token:service.token})};
    }
    const pinnedUrl = "url" in service ? validateServiceUrl(service.url) : undefined;
    const endpoint = await discovery.discover();
    if (!endpoint) throw new AgentUnavailableError();
    const discoveredUrl = validateServiceUrl(endpoint.url);
    if (pinnedUrl !== undefined && new URL(pinnedUrl).href !== new URL(discoveredUrl).href) throw new AgentUnavailableError();
    const headers = endpoint.headers;
    // Keep the configured spelling for exact persisted binding and installation fences.
    return {url:pinnedUrl ?? discoveredUrl,...(headers === undefined ? {} : {headers:Object.fromEntries(new Headers(headers))})};
  } catch { throw new AgentUnavailableError("Configured agent service is unavailable"); }
}
