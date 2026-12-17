import { assertEquals, assertRejects } from "@std/assert";
import type { BaseContext, ResolverMap } from "./resolver.ts";
import { ReleaseResolver } from "./mod.ts";
import { fromJSON } from "../decofile/fetcher.ts";
import defaults from "../manifest/fresh.ts";
import { Context } from "../../deco.ts";
import { HttpError } from "../errors.ts";
import { payloadToResolvable } from "../../runtime/features/invoke.ts";

const SECTION = "site/sections/minicart/minicart-recommendations.tsx";
const OTHER = "site/sections/Other.tsx";
const mk = () => {
  const section = Object.assign(
    (props: unknown) => ({ props, metadata: { component: SECTION } }),
    { type: "sections" },
  );
  const other = Object.assign((props: unknown) => ({ props }), {
    type: "sections",
  });
  const app = Object.assign(() => ({ apiKey: "secret" }), { type: "apps" });
  const resolvers = {
    ...defaults,
    [SECTION]: section,
    [OTHER]: other,
    "site/apps/site.ts": app,
  } as unknown as ResolverMap;
  const release = fromJSON({
    site: { __resolveType: "site/apps/site.ts" },
    "shared-minicart-recommendations": {
      __resolveType: SECTION,
      title: "Você também pode gostar",
      maxItems: 4,
    },
    "Other Saved": { __resolveType: OTHER, secret: 1 },
  });
  const resolver = new ReleaseResolver<BaseContext>({ release, resolvers });
  return (key: string, props: unknown = {}) =>
    resolver.resolve<unknown>(
      payloadToResolvable({ config: { key, props } } as never),
      {},
    );
};

Deno.test("without the override a saved section is refused (upstream rule)", async () => {
  const http = mk();
  const err = await assertRejects(
    () => http("shared-minicart-recommendations"),
    HttpError,
  );
  assertEquals(err.status, 404);
});

Deno.test("with the override only that section module opens", async () => {
  const http = mk();
  const run = Context.bind(
    {
      ...Context.active(),
      visibilityOverrides: { [SECTION]: "public" },
    } as never,
    async () => {
      assertEquals(await http("shared-minicart-recommendations"), {
        config: {
          props: { title: "Você também pode gostar", maxItems: 4 },
          metadata: { component: SECTION },
        },
      });
      for (
        const key of [
          "Other Saved",
          OTHER,
          "site",
          "state",
          "resolvables",
          "nope",
        ]
      ) {
        const err = await assertRejects(() => http(key), HttpError);
        assertEquals(err.status, 404, key);
      }
    },
  );
  await run();
});
