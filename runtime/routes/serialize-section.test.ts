import { assertEquals } from "@std/assert";
import type { FieldResolver } from "../../engine/core/resolver.ts";
import { createRenderSigner } from "../features/renderSignature.ts";
import { RENDER_SIGNATURE_PARAM } from "../features/renderSignatureParam.ts";

// The signer reads DECO_CRYPTO_KEY once per process, so set it before the
// module that signs is loaded.
const SECRET = "lazy-url-test-secret";
Deno.env.set("DECO_CRYPTO_KEY", SECRET);
const { buildLazyUrl } = await import("./serialize-section.ts");

Deno.test("buildLazyUrl signs what /deco/render verifies", () => {
  const resolveChain: FieldResolver[] = [
    { type: "resolvable", value: "pages-Home" },
    { type: "prop", value: "sections" },
    { type: "prop", value: "3" },
    { type: "resolver", value: "website/sections/Rendering/Lazy.tsx" },
  ];
  const url = new URL(
    buildLazyUrl(resolveChain, {
      href: "https://www.example.com/",
      pathTemplate: "/",
      renderSalt: "0",
      cb: "abc",
    }),
    "https://www.example.com",
  );
  const params = url.searchParams;

  const verify = createRenderSigner({ secret: SECRET }).verify(
    {
      props: params.get("props")!,
      resolveChain: params.get("resolveChain"),
      pathTemplate: params.get("pathTemplate")!,
    },
    params.get(RENDER_SIGNATURE_PARAM),
  );
  assertEquals(verify, { ok: true });
});
