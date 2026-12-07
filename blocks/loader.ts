// deno-lint-ignore-file no-explicit-any
import JsonViewer from "../components/JsonViewer.tsx";
import { RequestContext } from "../deco.ts";
import { ValueType } from "../deps.ts";
import type { Block, BlockModule, InstanceOf } from "../engine/block.ts";
import { FieldResolver } from "../engine/core/resolver.ts";
import { singleFlight } from "../engine/core/utils.ts";
import type { DecofileProvider } from "../engine/decofile/provider.ts";
import { HttpError } from "../engine/errors.ts";
import type { ResolverMiddlewareContext } from "../engine/middleware.ts";
import type { State } from "../mod.ts";
import { logger } from "../observability/otel/config.ts";
import {
  meter,
  OTEL_ENABLE_EXTRA_METRICS,
} from "../observability/otel/metrics.ts";
import {
  caches,
  ENABLE_LOADER_CACHE,
  revalidationLocker,
} from "../runtime/caches/mod.ts";
import { inFuture } from "../runtime/caches/utils.ts";
import type { DebugProperties } from "../utils/vary.ts";
import type { HttpContext } from "./handler.ts";
import {
  applyProps,
  type FnContext,
  type FnProps,
  gateKeeper,
  type GateKeeperAccess,
  type RequestState,
  type SingleFlightKeyFunc,
} from "./utils.tsx";

export type Loader = InstanceOf<typeof loaderBlock, "#/root/loaders">;

type CacheMode = "no-store" | "no-cache" | "stale-while-revalidate";

export interface LoaderModule<
  TProps = any,
  TState = any,
  TResult = any,
> extends BlockModule<FnProps<TProps, TResult>>, GateKeeperAccess {
  /**
   * Specifies caching behavior for the loader and its dependencies.
   *
   * - **no-store**:
   *   - Completely bypasses the cache, ensuring that the loader always runs and fetches fresh data.
   *   - This setting also changes `ctx.vary.shouldCache` to `false`, which prevents other dependent sections from being cached.
   *   - The `vary` is not set, even if the loader has a cache key.
   *
   * - **no-cache**:
   *   - Ignores the cache for the current loader run, but does not affect the caching behavior of other dependent blocks.
   *   - This is useful for loaders that should always execute but whose results can still be cached.
   *
   * - **stale-while-revalidate**:
   *   - If no data exists for a cache key, the loader runs, and the fresh data is returned.
   *   - If stale data is available, it is returned immediately while the loader runs in the background to revalidate and update the cache if the data is outdated.
   *
   * @default "no-store"
   */
  cache?: CacheMode | {
    maxAge: number;
  };
  // a null value avoid cache
  cacheKey?: (
    props: TProps,
    req: Request,
    ctx: FnContext<TState>,
  ) => string | null;

  /**
   * Decides whether a result the loader just produced may be written to the
   * loader cache. Runs right before the write, both on a cache miss and on the
   * background revalidation of a stale entry; never on the bypass paths
   * (`no-store`, `no-cache`, a null `cacheKey`, cache disabled), which do not
   * write. Returning `false` (a veto) hands the result to the caller without
   * storing it, and leaves any existing entry untouched:
   * - After a miss, the next request runs the loader again. The response that
   *   carries the vetoed result also gets `ctx.vary.shouldCache = false`, as a
   *   `no-store` loader would, so the page and render caches do not keep it
   *   either.
   * - After a revalidation, the previous entry keeps being served (and
   *   revalidated on each read) for as long as the cache engine retains the
   *   stale entry. The rejected result never rewrites it, so its lifetime is
   *   still the one set when it was stored: the LRU (FILE_SYSTEM) and REDIS
   *   engines evict it `STALE_TTL_PERIOD` after it expires (30 s by default),
   *   and from then on each request is a miss until a result is accepted.
   *
   * A veto counts as `status: "vetoed"` in the `loader_cache` counter, on top
   * of the miss or stale read that led to it, and a vetoed miss shows as
   * `miss-vetoed` in the loader's Server-Timing entry.
   *
   * Use it for answers that are valid to show once but harmful to repeat, such
   * as an empty search result caused by a transient upstream failure — without
   * throwing, which would turn the result into an error for every caller.
   *
   * When absent, every result is stored.
   */
  shouldCache?: (
    result: TResult,
    props: TProps,
    req: Request,
    ctx: FnContext<TState>,
  ) => boolean;

  /** @deprecated use cacheKey instead */
  singleFlightKey?: SingleFlightKeyFunc<TProps, HttpContext>;
}

interface LoaderDebugData extends DebugProperties {
  reason: {
    cache: NonNullable<CacheMode>;
    cacheKeyNull: boolean;
    /** The loader's `shouldCache` rejected this request's result. */
    vetoed?: boolean;
  };
}

export interface WrappedError {
  __isErr: true;
}
export const isWrappedError = (
  err: any | WrappedError,
): err is WrappedError => {
  return (err as WrappedError)?.__isErr;
};

export const isInvokeCtx = <TContext extends ResolverMiddlewareContext<any>>(
  ctx: TContext | TContext & { isInvoke: true },
): ctx is TContext & { isInvoke: true } => {
  return (ctx as TContext & { isInvoke: true })?.isInvoke;
};

export const wrapCaughtErrors = async <
  TConfig = any,
  TContext extends ResolverMiddlewareContext<any> = ResolverMiddlewareContext<
    any
  >,
>(_props: TConfig, ctx: TContext) => {
  if (isInvokeCtx(ctx)) { // invoke should not wrap caught errors.
    return ctx.next!();
  }
  try {
    return await ctx.next!();
  } catch (err) {
    if (err instanceof HttpError) {
      throw err;
    }
    return new Proxy({}, {
      get: (_target, prop) => {
        if (prop === "then") {
          return undefined;
        }
        if (prop === "__isErr") {
          return true;
        }

        /**
         * This proxy may be used inside islands.
         * Islands props are serialized by fresh's serializer.
         * This code makes it behave well with fresh's serializer
         */
        if (prop === "peek") {
          return undefined;
        }
        if (prop === "toJSON") {
          return () => null;
        }

        /**
         * No special case found, throw and hope to be caught by the
         * section's ErrorFallback
         */
        throw err;
      },
    });
  }
};

const stats = {
  cache: meter.createCounter("loader_cache", {
    unit: "1",
    valueType: ValueType.DOUBLE,
  }),
  latency: meter.createHistogram("resolver_latency", {
    description: "resolver latency",
    unit: "ms",
    valueType: ValueType.DOUBLE,
  }),
};

let maybeCache: Cache | undefined;

caches?.open("loader")
  .then((c) => maybeCache = c)
  .catch(() => maybeCache = undefined);

const MAX_AGE_S = parseInt(Deno.env.get("CACHE_MAX_AGE_S") ?? "60"); // 60 seconds

// Reuse TextEncoder instance to avoid repeated instantiation
const textEncoder = new TextEncoder();

const isCache = (c: Cache | undefined): c is Cache => typeof c !== "undefined";

const noop = () => "";

/**
 * Wraps the loader written by the user by adding support for:
 * 1. Caching
 * 2. Single Flight
 * 3. Tracing
 *
 * Performance optimizations applied:
 * - Reused TextEncoder instance to avoid repeated instantiation
 * - Optimized cache key generation using string concatenation
 * - Improved string concatenation for Content-Length header
 *
 * Exported for direct testability; the loader block's `adapt` is the only
 * production caller.
 */
export const wrapLoader = (
  {
    default: handler,
    cache = "no-store",
    cacheKey = noop,
    shouldCache,
    singleFlightKey,
    ...rest
  }: LoaderModule,
  resolveChain: FieldResolver[],
  release: DecofileProvider,
  blockKey: string,
  // Read per call because the shared cache opens asynchronously at boot.
  // Tests pass their own.
  getCache: () => Cache | undefined = () => maybeCache,
) => {
  const [cacheMaxAge, mode] = typeof cache === "string"
    ? [MAX_AGE_S, cache]
    : [cache?.maxAge, "stale-while-revalidate"];
  const flights = singleFlight<
    { json: Awaited<ReturnType<typeof handler>>; vetoed: boolean }
  >();
  const bgFlights = singleFlight();

  if (typeof singleFlightKey === "function") {
    console.warn(
      "singleFlightKey is deprecated and does not work anymore. Please use cacheKey instead",
    );
  }

  return {
    ...rest,
    default: async (
      props: Parameters<typeof handler>[0],
      req: Request,
      ctx: FnContext<State, any>,
    ): Promise<ReturnType<typeof handler>> => {
      // The module key, not ctx.resolverId. resolverId is the PATH walked to get
      // here, so the same loader with the same cacheKey gets a different entry per
      // caller: a decofile block resolves as "<page>@sections.N..." while
      // POST /live/invoke resolves as "obj". That split made the site and the
      // mobile app compute the very same payload twice. The module key is stable
      // within a deploy (a literal in manifest.gen.ts) and identical from every
      // caller, so both now read the same entry.
      //
      // What this shifts onto cacheKey: two INSTANCES of the same module (two
      // decofile blocks, different props) used to be told apart by resolverId.
      // Now only cacheKey separates them — it must encode every prop that
      // changes the result.
      const loader = blockKey;
      const start = performance.now();
      let status: "bypass" | "miss" | "stale" | "hit" | undefined;
      let vetoed = false;

      // Keeps this response out of the page and render caches, and tells a
      // `?__d` debug request which loader did it and why.
      const markResponseUncacheable = (reason: LoaderDebugData["reason"]) => {
        if (!ctx.vary) return;
        ctx.vary.shouldCache = false;
        const resolver = resolveChain.at(-1);
        ctx.debugEnabled && resolver &&
          ctx.vary.debug.push<LoaderDebugData>({ resolver, reason });
      };

      const loaderCache = getCache();
      const isCacheEngineDefined = isCache(loaderCache);
      const isCacheDisabled = !ENABLE_LOADER_CACHE ||
        !isCacheEngineDefined;

      const cacheKeyValue = cacheKey(props, req, ctx);
      const isCacheKeyNull = cacheKeyValue === null;
      const isCacheNoStore = mode === "no-store";
      const isCacheNoCache = mode === "no-cache";

      const bypassCache = isCacheNoStore || isCacheNoCache ||
        isCacheKeyNull || isCacheDisabled;

      try {
        // Should skip cache
        if (
          bypassCache ||
          // This code is unreachable, but the TS complains that cache is undefined because
          // it doesn't get that isCache is inside the bypassCache variable
          !isCache(loaderCache)
        ) {
          const shouldNotCache = isCacheNoStore || isCacheKeyNull;

          if (shouldNotCache) {
            markResponseUncacheable({
              cache: mode as CacheMode,
              cacheKeyNull: isCacheKeyNull,
            });
          }
          !shouldNotCache && ctx.vary?.push(cacheKeyValue);

          status = "bypass";
          stats.cache.add(1, { status, loader });

          RequestContext?.signal?.throwIfAborted();
          return await handler(props, req, ctx);
        }

        ctx.vary?.push(loader, cacheKeyValue);
        RequestContext?.signal?.throwIfAborted();

        const cache = loaderCache;

        const timing = ctx.monitoring?.timings.start("loader-hash");

        // K_REVISION is preferred over the revisionID from the release
        // because it does not change when only .decofile changes
        const revisionID = Deno.env.get("K_REVISION") ??
          (await release?.revision() ?? undefined);

        if (!revisionID) {
          logger.warn(`Could not get K_REVISION`);
          timing?.end();
          return await handler(props, req, ctx);
        }

        timing?.end();

        const cacheKeyUrl = `https://localhost/?${new URLSearchParams({
          resolver: loader,
          revision: revisionID,
          cacheKey: cacheKeyValue,
        })}`;
        const request = new Request(cacheKeyUrl);

        // `vetoed` travels with the result because a miss is single-flighted:
        // every caller that joined the flight gets this result, and each one
        // must mark its own response uncacheable.
        // A predicate that throws must not fail a request whose result is
        // already in hand, nor every caller sharing its flight: it counts as
        // a veto, which only skips the write.
        const isVetoed = (json: unknown) => {
          if (!shouldCache) return false;
          try {
            return !shouldCache(json, props, req, ctx);
          } catch (error) {
            logger.error(`loader shouldCache error ${loader}: ${error}`);
            return true;
          }
        };

        const callHandlerAndCache = async () => {
          const json = await handler(props, req, ctx);

          if (isVetoed(json)) {
            stats.cache.add(1, { status: "vetoed", loader });
            return { json, vetoed: true };
          }

          // Serialize and encode once on the main thread.
          const jsonStringEncoded = textEncoder.encode(JSON.stringify(json));

          const expires = new Date(Date.now() + (cacheMaxAge * 1e3))
            .toUTCString();
          const headerPairs: [string, string][] = [
            ["expires", expires],
            ["Content-Type", "application/json"],
            ["Content-Length", "" + jsonStringEncoded.length],
          ];

          // Cache write goes through the full chain (LRU → filesystem)
          // so the LRU registers the key for fast match lookups.
          // The filesystem layer offloads the actual I/O to a worker thread
          // when DECO_CACHE_WRITE_WORKER=true.
          cache.put(
            request,
            new Response(jsonStringEncoded, {
              headers: Object.fromEntries(headerPairs),
            }),
          ).catch((error) => logger.error(`loader error ${error}`));

          return { json, vetoed: false };
        };

        const staleWhileRevalidate = async () => {
          const matched = await cache.match(request).catch(() => null);

          if (!matched) {
            status = "miss";
            stats.cache.add(1, { status, loader });

            return await callHandlerAndCache();
          }

          const expires = matched.headers.get("expires");
          const isStale = expires ? !inFuture(expires) : false;

          if (isStale) {
            status = "stale";
            stats.cache.add(1, { status, loader });

            revalidationLocker.tryAcquire(request)
              .catch(() => true) // fail-open: locker error → allow revalidation
              .then((acquired) => {
                if (!acquired) return;
                return bgFlights.do(request.url, callHandlerAndCache);
              })
              .catch((error) => logger.error(`loader error ${error}`));
          } else {
            status = "hit";
            stats.cache.add(1, { status, loader });
          }

          // A stale read serves the stored entry whatever its revalidation
          // decides, so only a miss can hand a vetoed result to the caller.
          return { json: await matched.json(), vetoed: false };
        };

        const result = await flights.do(request.url, staleWhileRevalidate);
        vetoed = result.vetoed;
        if (vetoed) {
          markResponseUncacheable({
            cache: mode as CacheMode,
            cacheKeyNull: false,
            vetoed,
          });
        }
        return result.json;
      } finally {
        const dimension = { loader, status };
        if (OTEL_ENABLE_EXTRA_METRICS) {
          stats.latency.record(performance.now() - start, dimension);
        }
        ctx.monitoring?.currentSpan?.setDesc(vetoed ? "miss-vetoed" : status);
      }
    },
  };
};

const loaderBlock: Block<LoaderModule> = {
  type: "loaders",
  introspect: { includeReturn: true },
  adapt: <TProps = any>(mod: LoaderModule<TProps>, key: string) => [
    gateKeeper(mod.defaultVisibility, key),
    wrapCaughtErrors,
    (props: TProps, ctx: HttpContext<{ global: any } & RequestState>) =>
      applyProps(
        wrapLoader(mod, ctx.resolveChain, ctx.context.state.release, key),
      )(
        props,
        ctx,
      ),
  ],
  defaultPreview: (result) => {
    return {
      Component: JsonViewer,
      props: { body: JSON.stringify(result, null, 2) },
    };
  },
};

/**
 * <TResponse>(req:Request, ctx: HandlerContext<any, LiveConfig<TConfig>>) => Promise<TResponse> | TResponse
 * Loaders are arbitrary functions that always run in a request context, it returns the response based on the config parameters and the request.
 */
export default loaderBlock;
