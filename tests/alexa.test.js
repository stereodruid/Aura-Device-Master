import test from "node:test";
import assert from "node:assert/strict";
import {
  createAlexaClient,
  mergeDevices,
  runBatch,
  resolveEcho,
  reachability,
  source,
  filterDevices,
  toggleVisible,
  isProtected,
  isEcho,
  isGroup,
  deviceName,
  isMissingResourceError,  attachDeviceGroups,
  canAct,
  enrichEndpointDetails,
  summarizeRoutineActions,
  summarizeRoutineTriggers,
} from "../src/alexa.js";

test("Echo recognition supports top-level types and GraphQL categories", () => {
  assert.equal(isEcho({ deviceType: "ALEXA_VOICE_ENABLED" }), true);
  assert.equal(isEcho({ providerData: { categoryType: "ALEXA_VOICE_ENABLED" } }), true);
  assert.equal(isEcho({ deviceFamily: "ECHO" }), true);
  assert.equal(isEcho({ displayName: "Echo Lampe", providerData: { deviceType: "LIGHT" } }), false);
});

const d = {
  id: "entity-1",
  displayName: "Lampe",
  _admEndpointId: "ep-1",
  _admApplianceId: "legacy-1",
  _admEnablement: "ENABLED",
};
const response = (body, status = 200) =>
  new Response(body === null ? null : JSON.stringify(body), { status });
const endpoint = {
  endpointId: "ep-1",
  enablement: "ENABLED",
  legacyAppliance: { applianceId: "legacy-1" },
  legacyIdentifiers: { chrsIdentifier: { entityId: d.id } },
};
const noDelay = async () => {};

test("merge keeps IDs, adds GraphQL-only devices and clears unmatched metadata", () => {
  const result = mergeDevices(
    [{ id: d.id }, { id: "unknown", _admEndpointId: "stale" }, { id: "short" }],
    [
      endpoint,
      { endpointId: "amzn1.alexa.endpoint.short" },
      { endpointId: "gql-only" },
    ],
  );
  assert.equal(result.length, 4);
  assert.equal(result[0]._admApplianceId, "legacy-1");
  assert.equal(result[1]._admEndpointId, null);
  assert.equal(result[2]._admEndpointId, "amzn1.alexa.endpoint.short");
  assert.equal(result[3].id, "gql-only");
});
test("merge fails closed on ambiguous identities and malformed lists", () => {
  assert.throws(() => mergeDevices([], null));
  assert.throws(() =>
    mergeDevices([], [endpoint, { ...endpoint, endpointId: "other" }]),
  );
  assert.throws(() => mergeDevices([{ id: "same" }, { id: "same" }], []));
});
test("load rejects HTTP errors, GraphQL errors and missing endpoints", async () => {
  for (const failure of [
    () => response({}, 403),
    () => response({ errors: [{ message: "Denied" }] }),
    () => response({ data: {} }),
  ]) {
    const client = createAlexaClient(async (url) =>
      url.includes("entities") ? response([]) : failure(),
    );
    await assert.rejects(client.load());
  }
});
test("enable request uses V1 input argument and verifies identity and state", async () => {
  let sent;
  const client = createAlexaClient(async (_url, options) => {
    sent = JSON.parse(options.body);
    return response({
      data: {
        setEndpointEnablement: {
          endpoint: { endpointId: "ep-1", enablement: "DISABLED_BY_CUSTOMER" },
        },
      },
    });
  });
  await client.mutate(d, "disable");
  assert.match(sent.query, /setEndpointEnablement\(input: \$input\)/);
  assert.equal(sent.variables.input.endpointId, "ep-1");
});
test("mutations reject GraphQL errors delivered with HTTP 200", async () => {
  const client = createAlexaClient(async () =>
    response({ errors: [{ message: "Denied" }] }),
  );
  await assert.rejects(client.mutate(d, "disable"));
  await assert.rejects(client.mutate(d, "delete"));
});
test("enable rejects nested errors, wrong identity and wrong state", async () => {
  for (const result of [
    { error: { __typename: "Failure" } },
    { endpoint: { endpointId: "wrong", enablement: "ENABLED" } },
    { endpoint: { endpointId: "ep-1", enablement: "DISABLED_BY_CUSTOMER" } },
  ]) {
    const client = createAlexaClient(async () =>
      response({ data: { setEndpointEnablement: result } }),
    );
    await assert.rejects(client.mutate(d, "enable"));
  }
});
test("delete checks returned ID and accepts successful legacy 204", async () => {
  await assert.rejects(
    createAlexaClient(async () =>
      response({ data: { forgetEndpoint: { endpointId: "wrong" } } }),
    ).mutate(d, "delete"),
  );
  await createAlexaClient(async () => response(null, 204)).mutate(
    { ...d, _admEndpointId: null },
    "delete",
  );
});
test("delete falls back to the legacy appliance only for a missing GraphQL resource", async () => {
  const calls = [];
  const client = createAlexaClient(async (url, options) => {
    calls.push({ url, method: options.method });
    return url.includes("graphql")
      ? response({ errors: [{ message: "Resource does not exist" }] })
      : response(null, 204);
  });
  await client.mutate(d, "delete");
  assert.deepEqual(calls, [
    { url: "/nexus/v1/graphql", method: "POST" },
    { url: "/api/phoenix/appliance/legacy-1", method: "DELETE" },
  ]);
});
test("delete recovers a legacy ID only from the exact modern endpoint match", async () => {
  const calls = [];
  const client = createAlexaClient(async (url, options) => {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, operationName: body?.operationName });
    if (body?.operationName === "forgetEndpoint")
      return response({ errors: [{ message: "Resource does not exist" }] });
    if (body?.operationName === "getLegacyEndpointData")
      return response({
        data: {
          endpoints: {
            items: [
              { id: "other", legacyAppliance: { applianceId: "wrong" } },
              { id: "ep-1", legacyAppliance: { applianceId: "recovered-legacy" } },
            ],
          },
        },
      });
    return response(null, 204);
  });
  await client.mutate({ ...d, _admApplianceId: null }, "delete");
  assert.deepEqual(calls, [
    { url: "/nexus/v1/graphql", operationName: "forgetEndpoint" },
    { url: "/nexus/v1/graphql", operationName: "getLegacyEndpointData" },
    { url: "/api/phoenix/appliance/recovered-legacy", operationName: undefined },
  ]);
});
test("delete never uses the legacy fallback for unrelated, auth or rate-limit errors", async () => {
  for (const failure of [
    response({ errors: [{ message: "Permission denied" }] }),
    response({}, 401),
    response({}, 403),
    response({}, 429),
  ]) {
    let calls = 0;
    const client = createAlexaClient(async () => {
      calls++;
      return failure;
    });
    await assert.rejects(client.mutate(d, "delete"));
    assert.equal(calls, 1);
  }
});
test("missing GraphQL resource without a legacy ID gives an actionable error", async () => {
  const client = createAlexaClient(async () =>
    response({ errors: [{ message: "Endpoint not found" }] }),
  );
  await assert.rejects(client.mutate({ ...d, _admApplianceId: null }, "delete"), (error) => {
    assert.match(error.message, /keine löschbare Ressource.*Legacy-ID/i);
    assert.equal(error.code, "NO_SAFE_DELETE_ID");
    return true;
  });
  assert.equal(isMissingResourceError(Error("Resource does not exist")), true);
  assert.equal(isMissingResourceError(Error("Permission denied")), false);
});
test("batch cannot change protected devices without per-target authorization", async () => {
  let calls = 0;
  const echo = { ...d, providerData: { deviceType: "ALEXA_VOICE_ENABLED" } };
  assert(isProtected(echo));
  await assert.rejects(
    runBatch({ mutate: async () => calls++ }, [echo], "delete"),
  );
  assert.equal(calls, 0);
});
test("batch verifies deletion against fresh data including lingering entities", async () => {
  for (const remaining of [[d], [{ id: d.id }]]) {
    const result = await runBatch(
      { mutate: async () => {}, load: async () => remaining },
      [d],
      "delete",
      { delay: noDelay },
    );
    assert.equal(result.results[0].success, false);
  }
  const result = await runBatch(
    { mutate: async () => {}, load: async () => [] },
    [d],
    "delete",
    { delay: noDelay },
  );
  assert.equal(result.results[0].success, true);
});
test("batch does not report unchanged enablement as successful", async () => {
  const result = await runBatch(
    { mutate: async () => {}, load: async () => [d] },
    [d],
    "disable",
    { delay: noDelay },
  );
  assert.equal(result.results[0].success, false);
});
test("failed verification remains unconfirmed", async () => {
  const result = await runBatch(
    {
      mutate: async () => {},
      load: async () => {
        throw Error("offline");
      },
    },
    [d],
    "delete",
    { delay: noDelay },
  );
  assert.equal(result.verified, false);
  assert.equal(result.devices, null);
});
test("rate limit stops remaining commands and avoids an immediate reload", async () => {
  let calls = 0;
  const result = await runBatch(
    {
      mutate: async () => {
        calls++;
        throw Object.assign(Error("limit"), { status: 429 });
      },
      load: async () => {
        throw Error("must not load");
      },
    },
    [d, { ...d, id: "second", _admEndpointId: "second" }],
    "delete",
    { delay: noDelay },
  );
  assert.equal(calls, 1);
  assert.equal(result.results.length, 2);
  assert.equal(result.verified, false);
});
test("duplicate endpoint targets are executed once", async () => {
  let calls = 0;
  await runBatch(
    { mutate: async () => calls++, load: async () => [] },
    [d, { ...d, id: "alias" }],
    "delete",
    { delay: noDelay },
  );
  assert.equal(calls, 1);
});
test("batch reports progress and stops safely between requests", async () => {
  let cancel = false;
  let calls = 0;
  const updates = [];
  const second = { ...d, id: "second", _admEndpointId: "ep-2" };
  const result = await runBatch(
    {
      mutate: async () => {
        calls++;
        cancel = true;
      },
      load: async () => [],
    },
    [d, second],
    "delete",
    {
      delay: noDelay,
      shouldCancel: () => cancel,
      onProgress: (progress) => updates.push(progress),
    },
  );
  assert.equal(calls, 1);
  assert.equal(result.cancelled, true);
  assert.equal(result.results[1].skipped, true);
  assert.deepEqual(updates.at(-1), { completed: 1, total: 2, current: "Lampe" });
});
test("groups are attached by a unique name and use explicit group IDs", () => {
  const group = {
    id: "behavior-group",
    displayName: "Living Room",
    providerData: { categoryType: "GROUP" },
  };
  const attached = attachDeviceGroups([group], [
    {
      id: "amzn1.alexa.endpointGroup.room",
      friendlyName: { value: { text: "Living Room" } },
      memberDevices: { items: [{ id: "ep-1" }] },
    },
  ])[0];
  assert.equal(attached._admGroupId, "amzn1.alexa.endpointGroup.room");
  assert.deepEqual(attached._admGroupMemberEndpointIds, ["ep-1"]);
  assert.equal(canAct(attached, "groupRename"), true);
  assert.equal(canAct(attached, "groupAddMember"), true);
  assert.equal(canAct(attached, "groupRemoveMember"), true);
  // Groups are always protected, so add/remove/rename previews must offer allowProtected.
  assert.equal(isProtected(attached), true);
});
test("groups missing from the device inventory are added from the group list", () => {
  const known = {
    id: "behavior-group",
    displayName: "Living Room",
    providerData: { categoryType: "GROUP" },
  };
  const result = attachDeviceGroups([known], [
    { id: "g-room", friendlyName: { value: { text: "Living Room" } }, memberDevices: { items: [] } },
    {
      id: "g-vehicles",
      friendlyName: { value: { text: "Veicoli" } },
      memberDevices: { items: [{ id: "sensor-1" }, { id: "sensor-2" }] },
    },
  ]);
  assert.equal(result.length, 2);
  const added = result[1];
  assert.equal(isGroup(added), true);
  assert.equal(deviceName(added), "Veicoli");
  assert.equal(added._admGroupId, "g-vehicles");
  assert.deepEqual(added._admGroupMemberEndpointIds, ["sensor-1", "sensor-2"]);
  assert.equal(canAct(added, "groupRename"), true);
  assert.equal(attachDeviceGroups(result, [
    { id: "g-vehicles", friendlyName: { value: { text: "Veicoli" } }, memberDevices: { items: [] } },
  ]).length, 2);
});
test("group creation and rename send modern GraphQL inputs and verify by reread", async () => {
  const sent = [];
  let name = "Living Room";
  let created = false;
  const client = createAlexaClient(async (_url, options) => {
    const request = JSON.parse(options.body);
    sent.push(request);
    if (request.operationName === "createDeviceGroup") {
      created = true;
      return response({ data: { createDeviceGroup: { __typename: "CreateDeviceGroupResponse" } } });
    }
    if (request.operationName === "setEndpointFriendlyName") {
      name = request.variables.in.friendlyName;
      return response({ data: { setEndpointFriendlyName: { __typename: "SetEndpointFriendlyNameResponse" } } });
    }
    return response({
      data: {
        listDeviceGroups: {
          deviceGroups: created ? [{
            id: "group-1",
            friendlyName: { value: { text: name } },
            memberDevices: { items: [{ id: "ep-1" }] },
          }] : [],
        },
      },
    });
  });
  await client.createGroup("Living Room", ["ep-1"]);
  await client.renameGroup("group-1", "Lounge");
  const create = sent.find((entry) => entry.operationName === "createDeviceGroup");
  assert.deepEqual(create.variables.in, {
    friendlyName: "Living Room",
    memberDeviceIds: ["ep-1"],
  });
  assert.equal("associatedUnitIds" in create.variables.in, false);
  const rename = sent.find((entry) => entry.operationName === "setEndpointFriendlyName");
  assert.deepEqual(rename.variables.in, {
    endpointId: "group-1",
    friendlyName: "Lounge",
  });
});

test("group membership updates send UpdateDeviceGroupInput one by one and verify by reread", async () => {
  const sent = [];
  let members = ["ep-1"];
  const client = createAlexaClient(async (_url, options) => {
    const request = JSON.parse(options.body);
    sent.push(request);
    if (request.operationName === "updateDeviceGroup") {
      const { memberDeviceIds, memberDeviceIdsUpdateOperation } = request.variables.in;
      if (memberDeviceIdsUpdateOperation === "ADD") {
        members = [...new Set([...members, ...memberDeviceIds])];
      } else if (memberDeviceIdsUpdateOperation === "REMOVE") {
        members = members.filter((id) => !memberDeviceIds.includes(id));
      }
      return response({ data: { updateDeviceGroup: { __typename: "UpdateDeviceGroupsResponse" } } });
    }
    return response({
      data: {
        listDeviceGroups: {
          deviceGroups: [
            {
              id: "group-1",
              friendlyName: { value: { text: "Living Room" } },
              memberDevices: { items: members.map((id) => ({ id })) },
            },
          ],
        },
      },
    });
  });

  await client.updateGroupMembers("group-1", ["ep-2", "ep-3"], "ADD");
  assert.deepEqual(members, ["ep-1", "ep-2", "ep-3"]);
  const updates = sent.filter((entry) => entry.operationName === "updateDeviceGroup");
  assert.equal(updates.length, 2);
  assert.deepEqual(updates[0].variables.in, {
    deviceGroupId: "group-1",
    memberDeviceIds: ["ep-2"],
    memberDeviceIdsUpdateOperation: "ADD",
  });
  assert.deepEqual(updates[1].variables.in, {
    deviceGroupId: "group-1",
    memberDeviceIds: ["ep-3"],
    memberDeviceIdsUpdateOperation: "ADD",
  });

  await client.updateGroupMembers("group-1", ["ep-1"], "REMOVE");
  assert.deepEqual(members, ["ep-2", "ep-3"]);
});

test("routines can be listed (with limit=2000 and disabled routines) and executed with replaced Echo placeholders", async () => {
  let executedPreview = null;
  let fetchedAutomationsUrl = null;
  const client = createAlexaClient(async (url, options) => {
    if (url.includes("/api/behaviors/v2/automations")) {
      fetchedAutomationsUrl = url;
      return response([
        {
          automationId: "auto-1",
          name: "Guten Morgen",
          status: "ENABLED",
          description: "Morgenroutine",
          triggers: [{ type: "Alexa.Weather.Play", payload: { utterance: "Alexa, guten morgen" } }],
          sequence: {
            "@type": "com.amazon.alexa.behaviors.model.Sequence",
            startNode: {
              type: "Alexa.Speak",
              operationPayload: {
                deviceSerialNumber: "ALEXA_CURRENT_DSN",
                deviceType: "ALEXA_CURRENT_DEVICE_TYPE",
                textToSpeak: "Guten Morgen!",
              },
            },
          },
        },
        {
          automationId: "auto-2",
          name: "Inaktiv",
          status: "DISABLED",
          sequence: { startNode: { type: "Alexa.Speak", operationPayload: { textToSpeak: "Aus" } } },
        },
      ]);
    }
    if (url.includes("/api/devices-v2/device")) {
      return response({
        devices: [
          {
            serialNumber: "ECHO_SERIAL_123",
            deviceType: "ECHO_TYPE_456",
            deviceOwnerCustomerId: "CUST_789",
          },
        ],
      });
    }
    if (url.includes("/api/behaviors/preview")) {
      executedPreview = JSON.parse(options.body);
      return response({});
    }
    return response({});
  });

  const routines = await client.listRoutines();
  assert.equal(fetchedAutomationsUrl, "/api/behaviors/v2/automations?limit=2000");
  assert.equal(routines.length, 2);
  assert.equal(routines[0].name, "Guten Morgen");
  assert.equal(routines[0].status, "ENABLED");
  assert.equal(routines[0].triggerSummary, '"Alexa, guten morgen"');
  assert.equal(routines[0].raw.automationId, "auto-1");
  assert.equal(routines[1].name, "Inaktiv");
  assert.equal(routines[1].status, "DISABLED");

  await client.runRoutine(routines[0]);
  assert.ok(executedPreview);
  assert.equal(executedPreview.behaviorId, "PREVIEW");
  const parsedSeq = JSON.parse(executedPreview.sequenceJson);
  assert.equal(parsedSeq.startNode.operationPayload.deviceSerialNumber, "ECHO_SERIAL_123");
  assert.equal(parsedSeq.startNode.operationPayload.deviceType, "ECHO_TYPE_456");
});

test("routine triggers and nested sequence actions are summarized cleanly", () => {
  const triggers = summarizeRoutineTriggers([
    { type: "CustomUtterance", payload: { utterance: "Gute Nacht" } },
    { type: "ScheduledTime", payload: { schedule: { startTime: "22:30", recurrence: ["MO", "TU"] } } },
  ]);
  assert.deepEqual(triggers, ['"Gute Nacht"', "22:30 (MO, TU)"]);

  const steps = summarizeRoutineActions(
    {
      "@type": "com.amazon.alexa.behaviors.model.Sequence",
      startNode: {
        "@type": "com.amazon.alexa.behaviors.model.SerialNode",
        nodesToExecute: [
          {
            type: "Alexa.Speak",
            operationPayload: { textToSpeak: "Schlaf gut", deviceSerialNumber: "ALEXA_CURRENT_DSN" },
          },
          {
            "@type": "com.amazon.alexa.behaviors.model.ParallelNode",
            nodesToExecute: [
              { type: "Alexa.DeviceControls.Volume", operationPayload: { value: 25, deviceSerialNumber: "SN-1" } },
              {
                type: "Alexa.SmartHome.Batch",
                operationPayload: {
                  operations: [{ type: "Alexa.SmartHome.TurnOff", target: "ep-lamp" }],
                },
              },
            ],
          },
          { type: "Alexa.Wait", operationPayload: { duration: "PT5S" } },
        ],
      },
    },
    [
      { id: "d1", displayName: "Wohnzimmer Lampe", _admEndpointId: "ep-lamp" },
      { id: "d2", displayName: "Schlafzimmer Echo", serialNumber: "SN-1" },
    ],
  );
  assert.equal(steps.length, 4);
  assert.deepEqual(steps[0], { kind: "speak", label: "Speak", detail: "Schlaf gut", target: "" });
  assert.deepEqual(steps[1], { kind: "volume", label: "Volume", detail: "25%", target: "Schlafzimmer Echo" });
  assert.deepEqual(steps[2], { kind: "smarthome", label: "TurnOff", detail: "", target: "Wohnzimmer Lampe" });
  assert.deepEqual(steps[3], { kind: "wait", label: "Wait", detail: "PT5S", target: "" });
});

test("behavior availability is preferred and modern reachability is a fallback", () => {
  assert.equal(reachability({}), "Unbekannt");
  assert.equal(
    reachability({ _admReachability: "UNAVAILABLE", availability: "ONLINE" }),
    "Online",
  );
  assert.equal(reachability({ _admReachability: "UNAVAILABLE" }), "Offline");
  assert.equal(reachability({ _admReachability: "OK", _admDeleteUnavailable: true }), "Unbekannt");
  assert.equal(source({ id: "x", displayName: "Third party" }), "Andere");
});
test("legacy endpoint details enrich only the same endpoint ID", () => {
  const enriched = enrichEndpointDetails(
    [{ endpointId: "ep-1", legacyAppliance: null }],
    [
      { id: "other", legacyAppliance: { applianceId: "wrong" } },
      { id: "ep-1", legacyAppliance: { applianceId: "exact" } },
    ],
  );
  assert.equal(enriched[0].legacyAppliance.applianceId, "exact");
});
test("filter toggles protection and supports group membership and all searchable IDs", () => {
  const group = {
    id: "g",
    providerData: { categoryType: "GROUP", groupMembers: [d.id] },
  };
  assert.equal(filterDevices([d, group], { hideProtected: true }).length, 1);
  assert.equal(filterDevices([d, group], { hideProtected: false }).length, 2);
  assert.equal(filterDevices([d, group], { group: "g" }).length, 2);
  assert.equal(filterDevices([d], { search: "legacy-1 Lampe" }).length, 1);
  assert.equal(filterDevices([d], { status: "Offline" }).length, 0);
});
test("select visible compares identities, retains explicit hidden selection", () => {
  const checked = new Set(["a", "b"]);
  const visible = [{ id: "c" }, { id: "d" }];
  assert.deepEqual([...toggleVisible(checked, visible)], ["a", "b", "c", "d"]);
  assert.deepEqual(
    [...toggleVisible(new Set(["a", "b", "c", "d"]), visible)],
    ["a", "b"],
  );
});
test("Echo matching prioritizes IDs and accepts only one exact account name", () => {
  const echoes = ["FIRST", "SECOND"].map((serialNumber) => ({
    serialNumber,
    deviceType: "TYPE",
    deviceOwnerCustomerId: "CUSTOMER",
    accountName: `${serialNumber} Echo`,
  }));
  assert.equal(
    resolveEcho({ id: "SECOND", displayName: "Echo" }, echoes).serialNumber,
    "SECOND",
  );
  assert.equal(
    resolveEcho({ id: "endpoint-id", displayName: "FIRST Echo" }, echoes).serialNumber,
    "FIRST",
  );
  assert.throws(() =>
    resolveEcho({ id: "unrelated", displayName: "Missing" }, echoes),
  );
  assert.throws(() =>
    resolveEcho(
      { id: "endpoint-id", displayName: "FIRST Echo" },
      [...echoes, { ...echoes[0], serialNumber: "THIRD" }],
    ),
  );
});
test("TTS sends one request and stops on HTTP 429 without fallback attempts", async () => {
  let previews = 0;
  const client = createAlexaClient(async (url) => {
    if (url.includes("devices-v2"))
      return response({
        devices: [
          {
            serialNumber: "SECOND",
            deviceType: "TYPE",
            deviceOwnerCustomerId: "CUSTOMER",
          },
        ],
      });
    previews++;
    return response({}, 429);
  });
  await assert.rejects(client.speak({ id: "SECOND" }, "Test"));
  assert.equal(previews, 1);
});
test("Alexa actions use the current serial sequence payload for all three modes", async () => {
  for (const [mode, expectedType] of [
    ["speak", "Alexa.Speak"],
    ["announce", "AlexaAnnouncement.Announcement"],
    ["command", "Alexa.TextCommand"],
  ]) {
    let preview;
    const client = createAlexaClient(async (url, options) => {
      if (url.includes("devices-v2"))
        return response({
          devices: [{ serialNumber: "SERIAL", deviceType: "TYPE", deviceOwnerCustomerId: "CUSTOMER" }],
        });
      preview = JSON.parse(options.body);
      return response({});
    });
    await client.sendAlexaAction({ id: "SERIAL" }, " Test ", mode, "de-DE");
    const sequence = JSON.parse(preview.sequenceJson);
    assert.equal(sequence["@type"], "com.amazon.alexa.behaviors.model.Sequence");
    assert.equal(sequence.startNode["@type"], "com.amazon.alexa.behaviors.model.SerialNode");
    const operation = sequence.startNode.nodesToExecute[0];
    assert.equal(operation.type, expectedType);
    assert.equal(operation.operationPayload.deviceSerialNumber, "SERIAL");
    assert.equal(operation.operationPayload.deviceType, "TYPE");
    assert.equal(operation.operationPayload.locale, "de-DE");
  }
});
test("power rejects guessed endpoint IDs", async () => {
  let calls = 0;
  const client = createAlexaClient(async () => {
    calls++;
    return response({});
  });
  await assert.rejects(client.power({ ...d, _admApplianceId: null }, true));
  assert.equal(calls, 0);
});
