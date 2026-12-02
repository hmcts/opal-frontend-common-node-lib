import { pathToFileURL } from 'node:url';

let load: NodeJS.Require | undefined;

export function loadTelemetryModule<T>(name: string): T {
  if (!load) {
    // Angular's SSR bundle imports the library before monitoring starts. Use Node's
    // loader so the SDK and its instrumentation can share the native module cache.
    const nodeModule = process.getBuiltinModule('node:module');
    const bundled = (import.meta as ImportMeta & { webpack?: number }).webpack;
    const manifest = bundled
      ? nodeModule.findPackageJSON(
          '@hmcts/opal-frontend-common-node',
          pathToFileURL(process.argv[1] ?? `${process.cwd()}/`),
        )
      : import.meta.url;
    if (!manifest) {
      throw new Error('Could not locate the installed Opal frontend common Node library');
    }
    load = nodeModule.createRequire(manifest);
  }
  return load(name) as T;
}

export function activateHttpInstrumentation(): void {
  // OpenTelemetry patches the built-ins when Node loads them. Refresh the ESM
  // bindings for callers that imported HTTP ahead of configureMonitoring().
  loadTelemetryModule('node:http');
  loadTelemetryModule('node:https');
  process.getBuiltinModule('node:module').syncBuiltinESMExports();
}
