import assert from "node:assert/strict";
import test from "node:test";

import { UniversalRuleEngine } from "./UniversalRuleEngine.js";

function realEstateRules() {
  return [
    {
      keyname: "projectName",
      path: "project.name",
      type: "string",
      condition: "",
      defaultvalue: "",
      allowedvalue: "",
      isrequired: true,
      regex: "^[A-Z][A-Za-z ]+$",
    },
    {
      keyname: "category",
      path: "category",
      type: "string",
      condition: "",
      defaultvalue: "Residential",
      allowedvalue: "Residential, Commercial",
      isrequired: true,
      regex: "",
    },
    {
      keyname: "blockName",
      path: "blocks[*].name",
      type: "string",
      condition: "",
      defaultvalue: "",
      allowedvalue: "",
      isrequired: true,
      regex: "",
    },
    {
      keyname: "unitType",
      path: "blocks[*].units[*].type",
      type: "string",
      condition: "",
      defaultvalue: "",
      allowedvalue: "Apartment, Penthouse, Studio",
      isrequired: true,
      regex: "",
    },
    {
      keyname: "unitArea",
      path: "blocks[*].units[*].areaSqft",
      type: "number",
      condition: "",
      defaultvalue: "",
      allowedvalue: "",
      isrequired: true,
      regex: "",
    },
    {
      keyname: "furnished",
      path: "blocks[*].units[*].furnished",
      type: "boolean",
      condition: "",
      defaultvalue: "false",
      allowedvalue: "",
      isrequired: false,
      regex: "",
    },
    {
      keyname: "status",
      path: "blocks[*].units[*].status",
      type: "string",
      condition: "",
      defaultvalue: "Available",
      allowedvalue: "Available, Reserved",
      isrequired: true,
      regex: "",
    },
    {
      keyname: "terrace",
      path: "blocks[*].units[*].terraceSqft",
      type: "number",
      condition: "type === 'Penthouse' && category === 'Residential'",
      defaultvalue: "",
      allowedvalue: "",
      isrequired: true,
      regex: "",
    },
  ];
}

test("generates rule-only nested JSON, coerces values, defaults fields, and prunes inactive data", () => {
  const engine = new UniversalRuleEngine(realEstateRules());
  const input = {
    project: { name: "Sky Gardens", internalCode: "SECRET" },
    category: "Residential",
    type: "Studio",
    ignoredTopLevel: true,
    blocks: [
      {
        name: "Block A",
        ignoredBlockField: "remove",
        units: [
          {
            type: "Penthouse",
            areaSqft: "1450",
            furnished: "TRUE",
            terraceSqft: "250",
            privateNote: "remove",
          },
          {
            type: "Studio",
            areaSqft: "450",
            furnished: "false",
            terraceSqft: 90,
          },
        ],
      },
    ],
  };
  const before = structuredClone(input);

  const result = engine.evaluate(input);

  assert.equal(result.isValid, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.nextRequiredFields, []);
  assert.deepEqual(result.processedData, {
    category: "Residential",
    project: { name: "Sky Gardens" },
    blocks: [
      {
        name: "Block A",
        units: [
          {
            areaSqft: 1450,
            furnished: true,
            status: "Available",
            terraceSqft: 250,
            type: "Penthouse",
          },
          {
            areaSqft: 450,
            furnished: false,
            status: "Available",
            type: "Studio",
          },
        ],
      },
    ],
  });
  assert.deepEqual(input, before);
});

test("expands multiple wildcards using input array cardinality", () => {
  const engine = new UniversalRuleEngine([
    {
      keyname: "unitType",
      path: "blocks[*].units[*].type",
      type: "string",
      isrequired: true,
    },
  ]);

  const result = engine.evaluate({
    blocks: [
      { units: [{ type: "A" }, { type: "B" }] },
      { units: [{ type: "C" }, { type: "D" }] },
    ],
  });

  assert.equal(result.isValid, true);
  assert.deepEqual(result.processedData, {
    blocks: [
      { units: [{ type: "A" }, { type: "B" }] },
      { units: [{ type: "C" }, { type: "D" }] },
    ],
  });
});

test("preserves empty input arrays in generated output", () => {
  const engine = new UniversalRuleEngine([
    {
      keyname: "unitType",
      path: "blocks[*].units[*].type",
      type: "string",
      isrequired: true,
    },
  ]);

  assert.deepEqual(
    engine.evaluate({ blocks: [{ units: [] }] }).processedData,
    { blocks: [{ units: [] }] },
  );
  assert.deepEqual(engine.evaluate({ blocks: [] }).processedData, {
    blocks: [],
  });
});

test("reports required fields at concrete paths and retains invalid values", () => {
  const engine = new UniversalRuleEngine(realEstateRules());
  const result = engine.evaluate({
    project: { name: "sky-gardens" },
    category: "Residential",
    blocks: [
      {
        name: "Block A",
        units: [
          {
            type: "Penthouse_Invalid",
            areaSqft: "not-a-number",
            furnished: "not-a-boolean",
          },
          {
            type: "Penthouse",
            areaSqft: 1200,
          },
        ],
      },
    ],
  });

  assert.equal(result.isValid, false);
  assert.deepEqual(result.nextRequiredFields, [
    "blocks[0].units[1].terraceSqft",
  ]);
  assert.deepEqual(
    result.errors.find(
      (error) => error.path === "blocks[0].units[0].type",
    ),
    {
      path: "blocks[0].units[0].type",
      message:
        "Value 'Penthouse_Invalid' not allowed. Expected one of: [Apartment, Penthouse, Studio]",
    },
  );
  assert.deepEqual(
    result.errors.find(
      (error) => error.path === "blocks[0].units[0].areaSqft",
    ),
    {
      path: "blocks[0].units[0].areaSqft",
      message: "Expected type 'number' but received 'string'.",
    },
  );
  assert.deepEqual(
    result.errors.find((error) => error.path === "project.name"),
    {
      path: "project.name",
      message: "Value 'sky-gardens' does not match required pattern.",
    },
  );
  assert.equal(
    result.processedData.blocks[0].units[0].areaSqft,
    "not-a-number",
  );
  assert.equal(
    result.processedData.blocks[0].units[0].furnished,
    "not-a-boolean",
  );
});

test("stabilizes conditions that depend on generated defaults regardless of row order", () => {
  const engine = new UniversalRuleEngine([
    {
      keyname: "advancedDetail",
      path: "settings.detail",
      type: "string",
      condition: "mode === 'advanced'",
      defaultvalue: "Enabled",
      isrequired: true,
    },
    {
      keyname: "mode",
      path: "settings.mode",
      type: "string",
      defaultvalue: "advanced",
      allowedvalue: "basic, advanced",
      isrequired: true,
    },
  ]);

  const result = engine.evaluate({});

  assert.equal(result.isValid, true);
  assert.deepEqual(result.processedData, {
    settings: { detail: "Enabled", mode: "advanced" },
  });
});

test("uses local condition variables before global variables", () => {
  const engine = new UniversalRuleEngine([
    {
      keyname: "unitType",
      path: "blocks[*].units[*].type",
      type: "string",
      isrequired: true,
    },
    {
      keyname: "terrace",
      path: "blocks[*].units[*].terraceSqft",
      type: "number",
      condition: "type === 'Penthouse'",
      isrequired: true,
    },
  ]);

  const result = engine.evaluate({
    type: "Studio",
    blocks: [
      {
        units: [
          { type: "Penthouse", terraceSqft: "100" },
          { type: "Studio", terraceSqft: 20 },
        ],
      },
    ],
  });

  assert.equal(result.isValid, true);
  assert.equal(result.processedData.blocks[0].units[0].terraceSqft, 100);
  assert.equal(
    Object.hasOwn(result.processedData.blocks[0].units[1], "terraceSqft"),
    false,
  );
});

test("parses typed structural defaults", () => {
  const engine = new UniversalRuleEngine([
    {
      keyname: "features",
      path: "configuration.features",
      type: "array",
      defaultvalue: '["pool","gym"]',
      isrequired: true,
    },
    {
      keyname: "metadata",
      path: "configuration.metadata",
      type: "object",
      defaultvalue: '{"source":"csv"}',
      isrequired: true,
    },
  ]);

  const result = engine.evaluate({});
  assert.equal(result.isValid, true);
  assert.deepEqual(result.processedData, {
    configuration: {
      features: ["pool", "gym"],
      metadata: { source: "csv" },
    },
  });
});

test("rejects unsafe or malformed rule configurations", () => {
  assert.throws(
    () =>
      new UniversalRuleEngine([
        {
          keyname: "attack",
          path: "__proto__.polluted",
          type: "string",
        },
      ]),
    /unsafe key/u,
  );

  assert.throws(
    () =>
      new UniversalRuleEngine([
        {
          keyname: "attack",
          path: "safe.value",
          type: "string",
          condition: "process.exit()",
        },
      ]),
    /unexpected token|unsupported syntax/u,
  );

  assert.throws(
    () =>
      new UniversalRuleEngine([
        {
          keyname: "unsafeRegex",
          path: "name",
          type: "string",
          regex: "(a+)+$",
        },
      ]),
    /potentially unsafe regex/u,
  );

  assert.throws(
    () =>
      new UniversalRuleEngine([
        {
          keyname: "invalidDefault",
          path: "count",
          type: "number",
          defaultvalue: "not-a-number",
        },
      ]),
    /defaultvalue cannot be converted/u,
  );

  assert.throws(
    () =>
      new UniversalRuleEngine([
        { keyname: "first", path: "name", type: "string" },
        { keyname: "second", path: "name", type: "string" },
      ]),
    /Duplicate rule path/u,
  );
});

test("returns a deterministic engine error for non-converging rule conditions", () => {
  const engine = new UniversalRuleEngine([
    {
      keyname: "flag",
      path: "flag",
      type: "boolean",
      condition: "!flag",
      defaultvalue: "true",
    },
  ]);

  const first = engine.evaluate({});
  const second = engine.evaluate({});

  assert.equal(first.isValid, false);
  assert.match(first.errors[0].message, /did not converge/u);
  assert.deepEqual(first, second);
});

test("returns an EngineResult for invalid non-JSON payloads", () => {
  const engine = new UniversalRuleEngine([]);
  const result = engine.evaluate([]);

  assert.deepEqual(result, {
    isValid: false,
    errors: [
      {
        path: "$",
        message: "Input data must be a plain JSON object.",
      },
    ],
    nextRequiredFields: [],
    processedData: {},
  });
});
