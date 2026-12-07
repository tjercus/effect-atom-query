import { QueryClient } from "@effect-atom-query/query";
import { RegistryContext, RegistryProvider } from "@effect/atom-react";
import { type ManagedRuntime, Option, Result } from "effect";
import type { AtomRegistry } from "effect/reactivity";
import * as React from "react";

const QueryClientContext = React.createContext<QueryClient.Service | null>(null);

/**
 * @since 0.1.0
 * @category models
 */
export type QueryClientProviderProps = {
  readonly children?: React.ReactNode | undefined;
} & (
  | {
      /**
       * An existing registry to bind the client into and provide, instead of
       * a fresh one. Lets React and plain code share one app-wide registry.
       */
      readonly registry: AtomRegistry.AtomRegistry;
      readonly defaultIdleTTL?: never;
      readonly scheduleTask?: never;
      readonly timeoutResolution?: never;
    }
  | {
      readonly registry?: undefined;
      /** Forwarded to the `AtomRegistry`. */
      readonly defaultIdleTTL?: number | undefined;
      /** Forwarded to the `AtomRegistry`. */
      readonly scheduleTask?: ((f: () => void) => () => void) | undefined;
      /** Forwarded to the `AtomRegistry`. */
      readonly timeoutResolution?: number | undefined;
    }
) &
  (
    | { readonly client: QueryClient.Service; readonly runtime?: never }
    | {
        /** A runtime providing `QueryClient` (built synchronously). */
        readonly runtime: ManagedRuntime.ManagedRuntime<QueryClient.QueryClient, any>;
        readonly client?: never;
      }
  );

const keys = new WeakMap<QueryClient.Service, number>();
let nextKey = 0;
const keyOf = (client: QueryClient.Service): number => {
  let key = keys.get(client);
  if (key === undefined) {
    key = nextKey++;
    keys.set(client, key);
  }
  return key;
};

/**
 * Makes a `QueryClient` available to hooks and binds it to an `AtomRegistry`,
 * so query atoms work with `@effect/atom-react` hooks too
 * (`useAtomValue(todoQuery(1))`). Use this registry for your other atoms as well.
 *
 * The provider also provides `@effect/atom-react`'s `RegistryContext`, so do
 * not wrap the app in a separate `RegistryProvider`.
 *
 * ```tsx
 * const runtime = ManagedRuntime.make(QueryClient.layer().pipe(Layer.provideMerge(AppLayer)))
 * <QueryClientProvider runtime={runtime}><App /></QueryClientProvider>
 * ```
 *
 * By default the provider creates a fresh registry. Pass `registry` to bind the
 * client into an existing one instead, so code outside React (actions, the
 * HTTP layer) can share it:
 *
 * ```tsx
 * const registry = AtomRegistry.make({ scheduleTask }) // from @effect/atom-react
 * <QueryClientProvider runtime={runtime} registry={registry}><App /></QueryClientProvider>
 * ```
 *
 * The provider unbinds its client from a registry you pass when it unmounts,
 * but does not dispose either: dispose them yourself. Use one provider per
 * registry.
 *
 * @since 0.1.0
 * @category components
 */
export function QueryClientProvider(props: QueryClientProviderProps): React.ReactElement {
  const { client: clientProp, runtime, registry } = props;
  const client = React.useMemo(
    () => clientProp ?? runtime!.runSync(QueryClient.QueryClient),
    [clientProp, runtime],
  );
  useRegistryBinding(registry, client);
  return (
    <QueryClientContext.Provider value={client}>
      {registry !== undefined ? (
        <RegistryContext.Provider value={registry}>{props.children}</RegistryContext.Provider>
      ) : (
        <RegistryProvider
          key={keyOf(client)}
          initialValues={[QueryClient.initialValue(client)]}
          defaultIdleTTL={props.defaultIdleTTL}
          scheduleTask={props.scheduleTask}
          timeoutResolution={props.timeoutResolution}
        >
          {props.children}
        </RegistryProvider>
      )}
    </QueryClientContext.Provider>
  );
}

/** One provider's hold on a shared registry. */
interface Claim {
  readonly token: object;
  /** `active` until the provider unmounts or stops using this registry. */
  readonly lifecycle: { active: boolean };
  readonly client: QueryClient.Service;
}

/**
 * Per shared registry. `owner` is the last provider whose layout effect bound
 * the registry; it stays set after that provider unmounts, until the deferred
 * unbind runs or another provider commits. `pending` is a provider that bound
 * the registry during render without an active owner and has not committed
 * yet (e.g. one pre-rendered in a hidden `<Activity>`). Kept per registry, not
 * per provider instance, so a provider that takes over a registry (a remount,
 * a StrictMode replay, another provider) cancels the unbind of the one before
 * it.
 */
interface Binding {
  owner: Claim | undefined;
  pending: Claim | undefined;
  unbind: ReturnType<typeof setTimeout> | undefined;
}
const bindings = new WeakMap<AtomRegistry.AtomRegistry, Binding>();

/**
 * Marks the end of a provider's lifetime. With `<Activity>` (React 19.2+),
 * hiding disconnects layout effects but not insertion effects, so only the
 * insertion effect's cleanup means an unmount. Without `<Activity>`, layout
 * effects are used: their cleanup runs before the layout effects of a provider
 * mounting in the same commit. They also disconnect when a Suspense boundary
 * re-suspends; the client is then unbound until they reconnect.
 */
const useLifetimeEffect =
  "Activity" in (React as object) ? React.useInsertionEffect : React.useLayoutEffect;

const bindingOf = (registry: AtomRegistry.AtomRegistry): Binding => {
  let binding = bindings.get(registry);
  if (binding === undefined) {
    binding = { owner: undefined, pending: undefined, unbind: undefined };
    bindings.set(registry, binding);
  }
  return binding;
};

/**
 * Reports an error nothing can catch. `reportError` reaches `window.onerror`
 * and error trackers like a throw would; `console.error` where it is missing.
 */
const reportUncaught = (error: unknown): void => {
  if (typeof globalThis.reportError === "function") {
    globalThis.reportError(error);
  } else {
    console.error(error);
  }
};

const isActive = (claim: Claim | undefined): boolean => claim?.lifecycle.active === true;

const boundClient = (registry: AtomRegistry.AtomRegistry): QueryClient.Service | undefined =>
  Option.getOrUndefined(registry.get(QueryClient.current));

/**
 * Unbinds the registry on the next task, unless an active provider owns it by
 * then. Deferred, so a StrictMode replay, a client change or a provider
 * mounting in the same commit takes the registry over first. Only a client
 * bound by a provider that has since unmounted is unbound: one set from
 * outside React stays.
 */
const scheduleUnbind = (registry: AtomRegistry.AtomRegistry): void => {
  const binding = bindingOf(registry);
  if (binding.unbind !== undefined) {
    return;
  }
  binding.unbind = setTimeout(() => {
    binding.unbind = undefined;
    if (isActive(binding.owner)) {
      return;
    }
    const ended = [binding.owner, binding.pending].flatMap((claim) =>
      claim !== undefined && !claim.lifecycle.active ? [claim.client] : [],
    );
    binding.owner = undefined;
    if (!isActive(binding.pending)) {
      binding.pending = undefined;
      bindings.delete(registry);
    }
    // The app disposed (or reset) the registry before this ran: in tests,
    // `afterEach` usually disposes before testing-library unmounts. The
    // binding went with the registry's nodes, and a disposed registry throws
    // when accessed, so there is nothing to unbind.
    if (!registry.getNodes().has(QueryClient.current)) {
      return;
    }
    const bound = boundClient(registry);
    if (bound === undefined || !ended.includes(bound)) {
      return;
    }
    const unbound = Result.try(() => registry.set(QueryClient.current, Option.none()));
    // Query atoms still mounted by code outside this provider recompute
    // without a client and fail with `MissingQueryClientError`: that is what
    // unbinding means for them, and the binding is cleared all the same.
    // Anything else (e.g. a subscriber throwing) is reported, not thrown:
    // there is no caller in a timer to handle it.
    if (
      Result.isFailure(unbound) &&
      !(unbound.failure instanceof QueryClient.MissingQueryClientError)
    ) {
      reportUncaught(unbound.failure);
    }
  }, 0);
};

/**
 * Binds `client` into a registry passed by the app, and unbinds it on unmount.
 *
 * While no active provider owns the registry (none committed, or the owner has
 * unmounted and its deferred unbind has not run yet), the bind happens during
 * render, so children can read query atoms on their first render. No mounted
 * component can depend on an unowned binding, so this write notifies none.
 * If React discards that render (a suspended first mount that is then
 * removed), the client stays bound only until the next provider renders.
 * Rebinding an owned registry to another client would notify mounted
 * components, so it waits for the layout effect: until then, atom hooks see
 * the previous client for one render. A provider hidden by `<Activity>` keeps
 * its binding until it unmounts.
 */
const useRegistryBinding = (
  registry: AtomRegistry.AtomRegistry | undefined,
  client: QueryClient.Service,
): void => {
  const token = React.useRef<object>({}).current;
  const lifecycle = React.useMemo(() => ({ active: true }), [registry]);
  if (registry !== undefined) {
    const binding = bindingOf(registry);
    if (!isActive(binding.owner)) {
      binding.pending = { token, lifecycle, client };
      if (boundClient(registry) !== client) {
        registry.set(QueryClient.current, Option.some(client));
      }
    }
  }
  useLifetimeEffect(() => {
    lifecycle.active = true;
    return () => {
      lifecycle.active = false;
      if (registry !== undefined) {
        scheduleUnbind(registry);
      }
    };
  }, [registry, lifecycle]);
  React.useLayoutEffect(() => {
    if (registry === undefined) {
      return;
    }
    const binding = bindingOf(registry);
    clearTimeout(binding.unbind);
    binding.unbind = undefined;
    if (binding.owner !== undefined && binding.owner.token !== token && isActive(binding.owner)) {
      console.error(
        "Two QueryClientProviders share one AtomRegistry: query atoms in both trees use " +
          "whichever client was bound last. Give each provider its own registry.",
      );
    }
    binding.owner = { token, lifecycle, client };
    if (binding.pending?.token === token || !isActive(binding.pending)) {
      binding.pending = undefined;
    }
    if (boundClient(registry) !== client) {
      registry.set(QueryClient.current, Option.some(client));
    }
    // Hiding (`<Activity>`) also runs this cleanup; the unbind then finds the
    // owner still active and keeps the binding.
    return () => scheduleUnbind(registry);
  }, [registry, client, token, lifecycle]);
};

/**
 * @since 0.1.0
 * @category errors
 */
export class MissingQueryClientProviderError extends Error {
  constructor() {
    super("No QueryClient set, use <QueryClientProvider> to set one");
    this.name = "MissingQueryClientProviderError";
  }
}

/**
 * The client of the nearest {@link QueryClientProvider}, or `None` outside
 * one. For components that also work without a provider, such as devtools
 * that take the client as a prop.
 *
 * @since 1.4.0
 * @category hooks
 */
export const useQueryClientOption = (): Option.Option<QueryClient.Service> =>
  Option.fromNullOr(React.useContext(QueryClientContext));

/**
 * The client of the nearest {@link QueryClientProvider}.
 *
 * @since 0.1.0
 * @category hooks
 */
export const useQueryClient = (): QueryClient.Service => {
  const client = React.useContext(QueryClientContext);
  if (client === null) {
    throw new MissingQueryClientProviderError();
  }
  return client;
};
