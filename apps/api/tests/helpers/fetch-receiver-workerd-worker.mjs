// R-P2-49(1) platform-semantics pin, executed under workerd test mode (no port binding).
// Defect A root cause: workerd enforces the native fetch stub's global receiver, so storing
// bare `fetch` in a class field and calling it via the field receiver (`this.#f(...)`) throws
// "TypeError: Illegal invocation" — the exact RUN-4 #bridgeGetArchive stack. The closure
// capture + bare-call idiom (bridge-client.ts:52 / daemon-client.ts:45 lineage, and the new
// handle.ts/s3.ts default-fallback wrappers) must NOT throw a TypeError: a network-resolution
// error (any non-TypeError) proves the call was accepted by the platform.
// Contract violations throw inside test() ⇒ workerd prints [ FAIL ] and exits non-zero.

class FieldFetchCaller {
  #fetchImpl;

  constructor(mode) {
    // "raw": the pre-fix shape — native fetch stored directly into the field.
    // "wrapper": the R-P2-49(1) shape — wrapper arrow, bare inner call.
    this.#fetchImpl = mode === "raw" ? fetch : (input, init) => fetch(input, init);
  }

  call(url) {
    return this.#fetchImpl(url);
  }
}

async function classify(fn) {
  try {
    await fn();
    return { kind: "resolved", message: "" };
  } catch (error) {
    return {
      kind: error instanceof TypeError ? "TypeError" : "non-TypeError",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

// The unroutable target: 127.0.0.1 has no listener and the probe config grants no network
// service — a guaranteed failure whose ERROR CLASS (not text) is the measurement.
const TARGET = "http://127.0.0.1:1/selfhost-fetch-receiver-probe";

export default {
  async test() {
    const raw = await classify(() => new FieldFetchCaller("raw").call(TARGET));
    const wrapped = await classify(() => new FieldFetchCaller("wrapper").call(TARGET));
    console.log(
      `PROBE raw=${raw.kind}(${raw.message.slice(0, 60)}) wrapped=${wrapped.kind}(${wrapped.message.slice(0, 60)})`,
    );
    if (raw.kind !== "TypeError" || !/Illegal invocation/.test(raw.message)) {
      throw new Error(
        `platform drift: bare-fetch-in-field must reject Illegal-invocation TypeError, got ${raw.kind}(${raw.message})`,
      );
    }
    if (wrapped.kind === "TypeError") {
      throw new Error(
        `platform drift: wrapper-in-field must not throw TypeError, got ${wrapped.message}`,
      );
    }
  },
};
