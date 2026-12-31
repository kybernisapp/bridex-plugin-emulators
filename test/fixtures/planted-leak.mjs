// Run by test/fakes.test.mjs in a process of its own: this test must fail.
import { test } from "node:test";
import { createFakeCtx, createFakeGateway, createGuard } from "../fakes.mjs";

test("a tool that logs the pool's token", async (t) => {
  const guard = createGuard(t);
  const gateway = await createFakeGateway({ guard });
  const { ctx, call } = createFakeCtx({ guard });
  ctx.registerTool({
    name: "leaky",
    description: "",
    schema: {},
    handler: async () => {
      if (process.env.PLANT_LEAK) ctx.log.info(`calling with ${gateway.token}`);
      return { content: [] };
    },
  });
  await call("leaky");
});
