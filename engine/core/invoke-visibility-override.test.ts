import { assertEquals, assertRejects } from "@std/assert";
import type { BaseContext, ResolverMap } from "./resolver.ts";
import { ReleaseResolver } from "./mod.ts";
import { fromJSON } from "../decofile/fetcher.ts";
import { isExternallyResolvable } from "../manifest/defaults.ts";
import fresh from "../manifest/fresh.ts";
import { Context } from "../../deco.ts";
import { HttpError } from "../errors.ts";
import { payloadToResolvable } from "../../runtime/features/invoke.ts";

const SECTION = "site/sections/minicart/minicart-recommendations.tsx";
const OTHER = "site/sections/Other.tsx";
const APP = "site/apps/site.ts";

const section = Object.assign(
  (props: unknown) => ({ props, metadata: { component: SECTION } }),
  { type: "sections" },
);
const other = Object.assign((props: unknown) => ({ props }), {
  type: "sections",
});
const app = Object.assign(() => ({ apiKey: "secret" }), { type: "apps" });
const resolvers = {
  ...fresh,
  [SECTION]: section,
  [OTHER]: other,
  [APP]: app,
} as unknown as ResolverMap;
const release = fromJSON({
  site: { __resolveType: APP },
  "shared-minicart-recommendations": {
    __resolveType: SECTION,
    title: "Você também pode gostar",
    maxItems: 4,
  },
  alias: { __resolveType: "shared-minicart-recommendations" },
  "Other Saved": { __resolveType: OTHER, secret: 1 },
});
const resolver = new ReleaseResolver<BaseContext>({ release, resolvers });
// deno-lint-ignore no-explicit-any
const run = (payload: unknown): Promise<any> =>
  resolver.resolve(payloadToResolvable(payload as never), {});
const http = (key: string, props: unknown = {}) =>
  run({ config: { key, props } });
const within = (overrides: Record<string, string>, fn: () => Promise<void>) =>
  Context.bind(
    { ...Context.active(), visibilityOverrides: overrides } as never,
    fn,
  )();
const is404 = async (payload: unknown, label: string) => {
  const err = await assertRejects(() => run(payload), HttpError);
  assertEquals(err.status, 404, label);
};

Deno.test("without the override a saved section is refused (upstream rule)", async () => {
  await is404({ config: { key: "shared-minicart-recommendations" } }, "saved");
  await is404({ config: { key: SECTION } }, "by path");
});

Deno.test("a section listed public opens by key, by alias and by path", async () => {
  await within({ [SECTION]: "public" }, async () => {
    assertEquals(await http("shared-minicart-recommendations"), {
      config: {
        props: { title: "Você também pode gostar", maxItems: 4 },
        metadata: { component: SECTION },
      },
    });
    assertEquals((await http("alias")).config.props.maxItems, 4);
    // by key the saved props win; the caller only fills props not saved
    const byKey = await http("shared-minicart-recommendations", {
      title: "evil",
      extra: 1,
    });
    assertEquals(byKey.config.props.title, "Você também pode gostar");
    assertEquals(byKey.config.props.extra, 1);
    // by path every prop is the caller's
    assertEquals((await http(SECTION, { title: "x" })).config.props.title, "x");
  });
});

Deno.test("only that section opens; the rest stays closed", async () => {
  await within({ [SECTION]: "public" }, async () => {
    for (
      const key of [
        "Other Saved",
        OTHER,
        "site",
        APP,
        "state",
        "resolvables",
        "resolvers",
        "invoke",
        "preview",
        "Invoke@" + SECTION,
        "constructor",
        "__proto__",
        "nope",
      ]
    ) {
      await is404({ config: { key } }, key);
    }
    await is404(
      {
        a: { key: "shared-minicart-recommendations" },
        b: { key: "site" },
      },
      "batch with site",
    );
    // a listed section still cannot be nested in the caller's props
    assertEquals(
      isExternallyResolvable(
        SECTION,
        { resolvers, resolvables: release } as never,
      ),
      false,
    );
  });
});

Deno.test("the override opens sections only, never another type", async () => {
  await within({ [APP]: "public" }, async () => {
    await is404({ config: { key: "site" } }, "app listed public");
  });
  await within({ [SECTION]: "private" }, async () => {
    await is404(
      { config: { key: "shared-minicart-recommendations" } },
      "private",
    );
  });
  await within({ "shared-minicart-recommendations": "public" }, async () => {
    await is404(
      { config: { key: "shared-minicart-recommendations" } },
      "naming the saved key opens nothing",
    );
  });
});
