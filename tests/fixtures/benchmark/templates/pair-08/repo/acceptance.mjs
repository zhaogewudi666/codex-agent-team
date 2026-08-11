import assert from "node:assert/strict";
import {activateTab} from "./src/tabs.mjs";

const tabs = [{id: "overview", selected: true}, {id: "evidence", selected: false}];
const result = activateTab(tabs, "evidence");
assert.deepEqual(result, [{id: "overview", selected: false}, {id: "evidence", selected: true}]);
assert.deepEqual(tabs, [{id: "overview", selected: true}, {id: "evidence", selected: false}]);
assert.notEqual(result, tabs);
assert.throws(() => activateTab(tabs, "missing"), /unknown tab/i);
assert.throws(() => activateTab([{id: "same", selected: false}, {id: "same", selected: true}], "same"), /duplicate tab/i);
