// Pure policy functions. Inputs are verified metadata and explicit learning events.
const learningKinds = new Set(["encode", "confirmed_recall", "relearn"]);

function logSumExp(values) {
  if (!values.length) return -Infinity;
  const max = values.reduce((a, b) => Math.max(a, b), -Infinity);
  return max + Math.log(values.reduce((sum, x) => sum + Math.exp(x - max), 0));
}

export function learningTrace(events, { decay = 0.5, spacing = 0 } = {}) {
  if (
    !Number.isFinite(decay) ||
    decay <= 0 ||
    !Number.isFinite(spacing) ||
    spacing < 0
  ) {
    throw new RangeError("invalid_learning_parameters");
  }
  const trace = [];
  const seen = new Map();
  for (const event of events) {
    if (!learningKinds.has(event.kind)) continue;
    if (
      typeof event.id !== "string" ||
      !event.id ||
      !Number.isSafeInteger(event.atMs) ||
      event.atMs < 0
    ) {
      throw new TypeError("invalid_learning_event");
    }
    const prior = seen.get(event.id);
    if (prior) {
      if (prior.atMs !== event.atMs || prior.kind !== event.kind)
        throw new Error("learning_event_conflict");
      continue;
    }
    if (trace.length && event.atMs < trace.at(-1).atMs)
      throw new Error("learning_event_order");
    const exponent =
      spacing === 0
        ? decay
        : decay +
          spacing * Math.exp(baseActivation(trace, event.atMs) ?? -Infinity);
    if (!Number.isFinite(exponent))
      throw new RangeError("learning_exponent_overflow");
    seen.set(event.id, event);
    trace.push({ atMs: event.atMs, exponent });
  }
  return trace;
}

export function baseActivation(trace, atMs) {
  if (!Number.isSafeInteger(atMs) || atMs < 0)
    throw new RangeError("invalid_recall_time");
  const values = trace.map(({ atMs: learned, exponent }) => {
    if (
      !Number.isSafeInteger(learned) ||
      learned < 0 ||
      learned > atMs ||
      !Number.isFinite(exponent) ||
      exponent <= 0
    )
      throw new RangeError("invalid_trace");
    return -exponent * Math.log(Math.max(1, (atMs - learned) / 1000));
  });
  const activation = logSumExp(values);
  if (values.length && !Number.isFinite(activation))
    throw new RangeError("activation_overflow");
  return values.length ? activation : null;
}

export function recallProbability(activation, calibration) {
  if (activation === null || calibration == null) return null;
  const { intercept, slope } = calibration;
  if (![activation, intercept, slope].every(Number.isFinite) || slope < 0) {
    throw new RangeError("invalid_calibration");
  }
  const logit = intercept + slope * activation;
  const e = Math.exp(-Math.abs(logit));
  return logit >= 0 ? 1 / (1 + e) : e / (1 + e);
}

// Product defaults expressed as the age of a single, unreinforced trace.
// Additional confirmed learning events raise ACT-R activation naturally.
const fadeSeconds = { working: 24 * 3600, middle: 90 * 24 * 3600 };
export const recallPolicyVersion = "actr-fixed-0.5-fade-v1";
export function fadedFromRecall(tier, activation) {
  return (
    Object.hasOwn(fadeSeconds, tier) &&
    Number.isFinite(activation) &&
    activation < -0.5 * Math.log(fadeSeconds[tier])
  );
}
