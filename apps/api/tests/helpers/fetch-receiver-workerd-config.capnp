# R-P2-49(1) fetch-receiver probe config: minimal worker, sockets = [] — no port is bound.
# `workerd test` runs the worker's default.test() handler and maps its completion to PASS/FAIL
# (apps/api/tests/selfhost-fetch-receiver-workerd.test.ts spawns it).
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    ( name = "main", worker = (
      modules = [ ( name = "fetch-receiver-workerd-worker.mjs", esModule = embed "fetch-receiver-workerd-worker.mjs" ) ],
      compatibilityDate = "2026-06-01",
    ) ),
  ],
  sockets = [],
);
