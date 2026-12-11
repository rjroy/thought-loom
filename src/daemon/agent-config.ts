import { isAbsolute, resolve } from "node:path";
import { ConfigError } from "./config-error";
import { nonEmpty, record } from "../domain/validation";
import { validateServiceUrl } from "../agent/binding";
import { isNativeSessionIdentity } from "../storage/native-session-ownership";

export interface NativeToolsConfig {
  readonly callbackToken: string;
  readonly installationId: string;
  readonly standaloneToken?: string;
  readonly standaloneReads?: boolean;
}

/** Optional explicit operator-service configuration; no defaults from a model catalog. */
export interface AgentConfig {
  readonly service:
    | { readonly url: string; readonly token?: string; readonly discover?: never }
    | { readonly discover: true; readonly token?: never }
    | { readonly url: string; readonly discover: true; readonly token?: never };
  readonly directory: string;
  readonly model: { readonly providerID: string; readonly id: string };
  readonly effort: { readonly quick: string | null; readonly standard: string | null; readonly thorough: string | null };
  readonly nativeTools?: NativeToolsConfig;
  readonly exportTools?: { readonly callbackToken: string } & (
    | { readonly directory?: never; readonly model?: never }
    | { readonly directory: string; readonly model: { readonly providerID: string; readonly id: string } }
  );
}
/** Reads only the explicit map; malformed configured input raises the existing ConfigError. */
export function parseAgentConfig(env: Readonly<Record<string, string | undefined>>): AgentConfig | null {
  if (env.THOUGHTLOOM_AGENT_CONFIG === undefined) return null;
  try { return validateAgentConfig(JSON.parse(env.THOUGHTLOOM_AGENT_CONFIG)); }
  catch { throw new ConfigError("THOUGHTLOOM_AGENT_CONFIG must contain a valid explicit agent configuration"); }
}

export function validateAgentConfig(input: unknown): AgentConfig {
  try {
    function fields(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
      if (required.some(key => !Object.hasOwn(value,key)) || Object.keys(value).some(key => ![...required,...optional].includes(key))) throw new Error("Invalid fields");
    }
    const data = record(input);
    fields(data,["service","directory","model","effort"],["exportTools","nativeTools"]);
    const service = record(data.service);
    let selected: AgentConfig["service"];
    if (service.discover === true) {
      fields(service,["discover"],["url"]);
      selected = Object.freeze({discover:true,...(Object.hasOwn(service,"url") ? {url:validateServiceUrl(service.url)} : {})});
    } else {
      fields(service,["url"],["token"]);
      const url = validateServiceUrl(service.url);
      const token = service.token === undefined ? undefined : nonEmpty(service.token,"token");
      if (token !== undefined && /[\r\n\0]/.test(token)) throw new Error("Invalid token");
      selected = Object.freeze({url,...(token === undefined ? {} : {token})});
    }
    function location(value: unknown): string {
      const directory = nonEmpty(value,"directory");
      if (!isAbsolute(directory) || directory.includes("\0")) throw new Error("Invalid directory");
      return directory;
    }
    function modelRef(value: unknown): AgentConfig["model"] {
      const model = record(value); fields(model,["providerID","id"]);
      return Object.freeze({providerID:nonEmpty(model.providerID,"providerID"),id:nonEmpty(model.id,"id")});
    }
    const directory = location(data.directory), model = modelRef(data.model);
    const effort = record(data.effort); fields(effort,["quick","standard","thorough"]);
    const variant = (value: unknown) => value === null ? null : nonEmpty(value,"variant");
    function callbackCredential(value: unknown): string {
      if (typeof value !== "string" || !/^[\x21-\x7e]+$/.test(value)) throw new Error("Invalid callback token");
      return value;
    }
    let exportTools: AgentConfig["exportTools"];
    if (Object.hasOwn(data,"exportTools")) {
      const tools = record(data.exportTools); fields(tools,["callbackToken"],["directory","model"]);
      const callbackToken = callbackCredential(tools.callbackToken);
      if (Object.hasOwn(tools,"directory") || Object.hasOwn(tools,"model")) {
        const guardedDirectory = resolve(location(tools.directory)), guardedModel = modelRef(tools.model);
        if (guardedDirectory === resolve(directory) || guardedModel.providerID === model.providerID) throw new Error("Native Export must use a separate route");
        exportTools = Object.freeze({callbackToken,directory:guardedDirectory,model:guardedModel});
      } else exportTools = Object.freeze({callbackToken});
    }
    let nativeTools: NativeToolsConfig | undefined;
    if (Object.hasOwn(data,"nativeTools")) {
      const tools = record(data.nativeTools);
      fields(tools,["callbackToken","installationId"],["standaloneToken","standaloneReads"]);
      const {installationId,standaloneReads} = tools;
      if (!isNativeSessionIdentity(installationId) || !("url" in selected)) throw new Error("Invalid native installation pairing");
      // HTTP Headers normalizes surrounding whitespace. Paired credentials must compare
      // exactly as sent; keep the non-paired service token contract unchanged.
      if (selected.token !== undefined) callbackCredential(selected.token);
      const callbackToken = callbackCredential(tools.callbackToken);
      const standaloneToken = Object.hasOwn(tools,"standaloneToken") ? callbackCredential(tools.standaloneToken) : undefined;
      if (Object.hasOwn(tools,"standaloneReads") && typeof standaloneReads !== "boolean") throw new Error("Invalid standalone read opt-in");
      if (standaloneReads === true && standaloneToken === undefined) throw new Error("Standalone reads require a distinct credential");
      const tokens = [callbackToken,standaloneToken,exportTools?.callbackToken,selected.token].filter(token => token !== undefined);
      if (new Set(tokens).size !== tokens.length) throw new Error("Conflicting native credentials");
      nativeTools = Object.freeze({callbackToken,installationId,...(standaloneToken === undefined ? {} : {standaloneToken}),
         ...(typeof standaloneReads !== "boolean" ? {} : {standaloneReads})});
    }
    return Object.freeze({ service: selected, directory, model,
      effort: Object.freeze({quick:variant(effort.quick),standard:variant(effort.standard),thorough:variant(effort.thorough)}),
      ...(exportTools === undefined ? {} : {exportTools}),
      ...(nativeTools === undefined ? {} : {nativeTools}),
    });
  } catch { throw new ConfigError("THOUGHTLOOM_AGENT_CONFIG must contain a valid explicit agent configuration"); }
}
