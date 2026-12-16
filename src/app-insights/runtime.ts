import { pathToFileURL, urlToHttpOptions } from 'node:url';

type HttpModule = Pick<typeof import('node:http'), 'request' | 'get'>;
type InstrumentedRequest = HttpModule['request'] & { __unwrap?: () => void };
type HttpInstrumentationOptions = { enabled?: boolean; disableOutgoingRequestInstrumentation?: boolean };

let load: NodeJS.Require | undefined;
const normalizedRequests = new WeakSet<InstrumentedRequest>();

export function getTelemetryRequire(): NodeJS.Require {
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
  return load;
}

export function loadTelemetryModule<T>(name: string): T {
  return getTelemetryRequire()(name) as T;
}

function normalizeUrlRequests(http: HttpModule, name: keyof HttpModule): void {
  const request: InstrumentedRequest = http[name];
  const unwrap = request.__unwrap;
  if (!unwrap || normalizedRequests.has(request)) return;

  const normalized = new Proxy(request, {
    apply(target, receiver, args: unknown[]) {
      const [input, options, callback] = args;
      if (!(input instanceof URL)) return Reflect.apply(target, receiver, args);

      const requestOptions = { host: undefined, ...urlToHttpOptions(input) };
      if (typeof options !== 'function') Object.assign(requestOptions, options);
      // The instrumentation's string overload keeps Node's HTTPS port defaults.
      return Reflect.apply(target, receiver, [
        input.href,
        requestOptions,
        typeof options === 'function' ? options : callback,
      ]);
    },
    get(target, key, receiver) {
      if (key !== '__unwrap') return Reflect.get(target, key, receiver);
      return () => {
        // OpenTelemetry restores the original only if its own wrapper is installed.
        if (http[name] !== normalized) return;
        http[name] = target;
        unwrap.call(target);
        process.getBuiltinModule('node:module').syncBuiltinESMExports();
      };
    },
  });
  normalizedRequests.add(normalized);
  http[name] = normalized;
}

export function activateHttpInstrumentation(options: HttpInstrumentationOptions | undefined): void {
  if (!options?.enabled) return;

  // Loading the built-ins installs the OpenTelemetry wrappers. Normalize URL
  // options before they reach those wrappers, then refresh named ESM imports.
  const http = loadTelemetryModule<HttpModule>('node:http');
  const https = loadTelemetryModule<HttpModule>('node:https');
  if (options.disableOutgoingRequestInstrumentation) return;

  normalizeUrlRequests(http, 'request');
  normalizeUrlRequests(http, 'get');
  normalizeUrlRequests(https, 'request');
  normalizeUrlRequests(https, 'get');
  process.getBuiltinModule('node:module').syncBuiltinESMExports();
}
