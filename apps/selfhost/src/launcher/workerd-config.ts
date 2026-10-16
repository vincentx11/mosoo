export interface WorkerdRenderOptions {
  bundleFileName: string;
  socketAddress: string;
  doStoragePath: string;
  vars: Record<string, string>;
  jsonBindings: Record<string, string>;
  durableObjectClasses: string[];
}

const quote = (value: string): string => JSON.stringify(value);

export function renderWorkerdConfig(options: WorkerdRenderOptions): string {
  const bindingLines = [
    ...Object.entries(options.vars).map(
      ([name, value]) => `        ( name = ${quote(name)}, text = ${quote(value)} ),`,
    ),
    ...Object.entries(options.jsonBindings).map(
      ([name, value]) => `        ( name = ${quote(name)}, json = ${quote(value)} ),`,
    ),
    ...options.durableObjectClasses.map(
      (name) => `        ( name = ${quote(name)}, durableObjectNamespace = ${quote(name)} ),`,
    ),
  ];
  const namespaceLines = options.durableObjectClasses.map(
    (name) =>
      `        ( className = ${quote(name)}, uniqueKey = ${quote(name)}, enableSql = true ),`,
  );
  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    ( name = "api", worker = (
      modules = [ ( name = "index.mjs", esModule = embed ${quote(options.bundleFileName)} ) ],
      compatibilityDate = "2026-06-01",
      compatibilityFlags = ["nodejs_compat"],
      bindings = [
${bindingLines.join("\n")}
      ],
      durableObjectNamespaces = [
${namespaceLines.join("\n")}
      ],
      durableObjectStorage = ( localDisk = "do-storage" ),
    ) ),
    # Self-host needs outbound network to reach the D1 sidecar (127.0.0.1) and the
    # operator's S3 endpoint (private LAN). Default workerd network policy permits
    # only "public" addresses, which blocks both — grant local + private here.
    ( name = "internet", network = ( allow = ["public", "private", "local"] ) ),
    ( name = "do-storage", disk = ( path = ${quote(options.doStoragePath)}, writable = true ) ),
  ],
  sockets = [ ( name = "http", address = ${quote(options.socketAddress)}, http = (), service = "api" ) ],
);
`;
}
