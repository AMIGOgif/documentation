"use strict";
const test = require("node:test");
test("takes forever", async () => {
  await new Promise((r) => setTimeout(r, 30000));
});
