function clockFields<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new Error("Invalid Search clock callback");
  }
  return value as Record<K, unknown>;
}

function daemonTime(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
      || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new Error("Invalid Search daemon time");
  }
  return value;
}

function clockSample(clock: unknown, daemonObservedAt: unknown) {
  const { at, timeZone } = clockFields(clock, ["at", "timeZone"]);
  if (typeof at !== "string" || typeof timeZone !== "string" || !/^[A-Za-z_][A-Za-z0-9_+./-]*$/.test(timeZone)) {
    throw new Error("Invalid Search client clock");
  }
  const local = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(at);
  const instant = new Date(at);
  if (!local || !Number.isFinite(instant.getTime())) throw new Error("Invalid Search client time");
  const formatter = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", { timeZone,
    era: "short", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const parts = new Map(formatter.formatToParts(instant).map(part => [part.type, part.value]));
  const keys = ["year", "month", "day", "hour", "minute", "second"] as const;
  if (keys.some((key, index) => {
    const part = Number(parts.get(key));
    return (key === "year" && parts.get("era") === "BC" ? 1 - part : part) !== Number(local[index + 1]);
  })) throw new Error("Search client time contradicts its calendar or zone");
  return { clock: { at, timeZone }, daemonObservedAt: daemonTime(daemonObservedAt) };
}

// The plugin is deployed separately; validate the daemon's closed callback shape here.
export function readSearchClockCallback(value: unknown) {
  const { clockContext } = clockFields(value, ["clockContext"]);
  const { requestAnchor, observedNow } = clockFields(clockContext, ["requestAnchor", "observedNow"]);
  const anchor = clockFields(requestAnchor, ["clock", "daemonObservedAt"]);
  const observed = clockFields(observedNow, ["clock", "daemonObservedAt", "daemonNow", "ageMs", "source",
    "clientMinusDaemonMs", "offsetBasis", "backwardClockDiscontinuity"]);
  const sample = clockSample(observed.clock, observed.daemonObservedAt);
  const daemonNow = daemonTime(observed.daemonNow);
  const age = Date.parse(daemonNow) - Date.parse(sample.daemonObservedAt);
  const ageMs = age < 0 ? null : age;
  const clientMinusDaemonMs = Date.parse(sample.clock.at) - Date.parse(sample.daemonObservedAt);
  const { source, offsetBasis, backwardClockDiscontinuity } = observed;
  if ((source !== "latest" && source !== "last-reported") || offsetBasis !== "apparent-including-transit-delay"
      || typeof backwardClockDiscontinuity !== "boolean" || (age < 0 && !backwardClockDiscontinuity)
      || observed.ageMs !== ageMs || observed.clientMinusDaemonMs !== clientMinusDaemonMs) {
    throw new Error("Invalid Search clock provenance");
  }
  return {
    requestAnchor: clockSample(anchor.clock, anchor.daemonObservedAt),
    observedNow: { ...sample, daemonNow, ageMs, source, clientMinusDaemonMs, offsetBasis, backwardClockDiscontinuity },
  };
}
