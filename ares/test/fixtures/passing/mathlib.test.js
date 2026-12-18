"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { add, factorial } = require("./mathlib.js");

test("add sums two numbers", () => {
  assert.equal(add(2, 3), 5);
});

test("factorial computes 5! = 120", () => {
  assert.equal(factorial(5), 120);
});
